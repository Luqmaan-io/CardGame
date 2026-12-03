import { Server, Socket } from 'socket.io';
import { Suit, Card, GameState } from '../engine/types';
import { createDeck, shuffleDeck, dealCards } from '../engine/deck';
import { isValidCombo } from '../engine/validation';
import { applyPlay, advanceTurn, drawCard, declareOnCards, applyTimeout } from '../engine/state';
import { pickAIMove } from '../engine/ai';
import {
  createRoom,
  joinRoom,
  leaveRoom,
  getRoomBySocket,
  updateRoom,
  getRoom,
  setSocketRoom,
  removeSocketRoom,
} from './roomManager';
import { Room, QueueEntry } from './types';
import {
  enqueuePlayer,
  removePlayer,
  listQueue,
  getQueueLength,
  getDeadline,
  armDeadline,
  claimBatch,
  resolveDeadline,
} from './lib/queueStore';

// ─── Matchmaking queue ────────────────────────────────────────────────────────
// Queue state lives in Redis (see server/lib/queueStore.ts), not in process
// memory, so every dyno sees the same queue and the same wait window. Two
// players who hit Quick Play at the same moment are matched with each other
// whichever processes they happen to be connected to.

const QUEUE_WAIT_MS = 60000;
const TARGET_PLAYERS = 4;
const MIN_PLAYERS = 2;
/** How often each process checks the shared wait window. */
const QUEUE_SWEEP_MS = 1000;

// ─── Server-side turn timer ───────────────────────────────────────────────────

const roomTimers = new Map<string, NodeJS.Timeout>();

function clearTurnTimer(roomId: string): void {
  const existing = roomTimers.get(roomId);
  if (existing) {
    clearTimeout(existing);
    roomTimers.delete(roomId);
  }
}

async function startTurnTimer(roomId: string, io: Server): Promise<void> {
  clearTurnTimer(roomId);
  const room = await getRoom(roomId);
  if (!room) return;
  const duration = room.turnDuration ?? 30;
  if (duration === 0) return;  // no limit — don't start timer

  // In ranked rooms, check if it's an AI's turn and handle immediately
  if (room.isRanked && room.state) {
    const currentPlayer = room.state.players[room.state.currentPlayerIndex];
    const roomPlayer = room.players.find((p) => p.playerId === currentPlayer?.id);
    if (roomPlayer?.isAI) {
      handleRankedAITurn(roomId, io);
      return;
    }
  }

  const timer = setTimeout(() => handleTimeout(roomId, io), duration * 1000);
  roomTimers.set(roomId, timer);
}

async function handleTimeout(roomId: string, io: Server): Promise<void> {
  roomTimers.delete(roomId);
  const room = await getRoom(roomId);
  if (!room || !room.state) return;

  const currentPlayer = room.state.players[room.state.currentPlayerIndex];
  if (!currentPlayer) return;

  const currentStrikes = room.state.timeoutStrikes[currentPlayer.id] ?? 0;
  const newStrikes = currentStrikes + 1;
  const strikesRemaining = Math.max(0, 3 - newStrikes);

  const roomPlayer = room.players.find((p) => p.playerId === currentPlayer.id);
  const playerName = roomPlayer?.name ?? currentPlayer.id.slice(0, 8);

  io.to(roomId).emit('game:timeout', { playerId: currentPlayer.id, playerName, strikesRemaining });

  const newState = applyTimeout(room.state);
  const timedState = newState.phase === 'game-over' ? newState : withTimer(newState);
  const updated: Room = {
    ...room,
    state: timedState,
    status: timedState.phase === 'game-over' ? 'finished' : 'playing',
  };
  await updateRoom(updated);
  io.to(roomId).emit('game:state', { state: timedState });

  if (timedState.phase !== 'game-over') {
    startTurnTimer(roomId, io);
  }
}

function withTimer(state: GameState): GameState {
  if (state.phase === 'game-over') return state;
  return { ...state, timerStartedAt: Date.now() };
}

function initGameState(room: Room): GameState {
  const deck = shuffleDeck(createDeck());
  const playerIds = room.players.map((p) => p.playerId);
  const { hands, remaining } = dealCards(deck, playerIds.length, 7);

  const players = room.players.map((p, i) => ({
    id: p.playerId,
    hand: hands[i] ?? [],
    isHuman: true,
    colourHex: p.colourHex,
    avatarId: p.avatarId,
    cardBackId: p.cardBackId ?? 'back_00',
    cardFaceId: p.cardFaceId ?? 'face_00',
  }));

  const startCard = remaining[0]!;
  const drawPile = remaining.slice(1);

  return {
    deck: drawPile,
    discard: [startCard],
    players,
    currentPlayerIndex: 0,
    direction: 'clockwise',
    activeSuit: null,
    pendingPickup: 0,
    pendingPickupType: null,
    skipsRemaining: 0,
    phase: 'play',
    winnerId: null,
    timerStartedAt: null,
    timeoutStrikes: {},
    sessionScores: {},
    onCardsDeclarations: [],
    currentPlayerHasActed: false,
    placements: [],
    consecutiveDraws: {},
  };
}

function getPlayerName(playerId: string, room: Room): string {
  return room.players.find((p) => p.playerId === playerId)?.name ?? playerId.slice(0, 8);
}

// ─── Matchmaking helpers ──────────────────────────────────────────────────────

async function broadcastQueueUpdate(io: Server): Promise<void> {
  const [queue, deadline] = await Promise.all([listQueue(), getDeadline()]);
  const now = Date.now();
  // Everyone in the queue shares one wait window, so everyone counts down to
  // the same deadline. io.to(socketId) reaches the socket through the Socket.io
  // Redis adapter wherever it is connected.
  const estimatedWait = Math.max(0, (deadline ?? now + QUEUE_WAIT_MS) - now);

  queue.forEach((entry, index) => {
    io.to(entry.socketId).emit('queue:update', {
      playersInQueue: queue.length,
      position: index + 1,
      estimatedWait,
    });
  });
}

/**
 * Make sure a wait window is open for whoever is still queued.
 *
 * Called after a game starts so that leftover players get a fresh full
 * QUEUE_WAIT_MS rather than being dropped into an instant undersized game, or
 * left queued with no window pending at all. `force` reopens a window that has
 * already closed; without it an open window is left where it is.
 */
async function armMatchmakingTimer(io: Server, force = false): Promise<void> {
  if ((await getQueueLength()) === 0) return;
  await armDeadline(QUEUE_WAIT_MS, force);
  await broadcastQueueUpdate(io);
}

/**
 * Start a game if a full table is queued right now.
 *
 * The claim is a single atomic Redis pop, so when two processes try at once
 * only one gets the players — they cannot both splice the same people into
 * different rooms. Returns whether a game was started.
 */
async function tryStartFullGame(io: Server): Promise<boolean> {
  const players = await claimBatch(TARGET_PLAYERS, TARGET_PLAYERS);
  if (players.length === 0) return false;
  await startMatchmakingGame(io, players);
  return true;
}

/**
 * One sweep of the shared wait window. Every process runs this on its own
 * interval; resolveDeadline() hands a closed window to exactly one of them, so
 * a window is never acted on twice.
 */
async function sweepMatchmaking(io: Server): Promise<void> {
  try {
    const result = await resolveDeadline(TARGET_PLAYERS, MIN_PLAYERS, QUEUE_WAIT_MS);

    if (result.action === 'start') {
      // Window closed with at least MIN_PLAYERS — remaining slots fill with AI.
      await startMatchmakingGame(io, result.entries);
      return;
    }

    if (result.action === 'abandon') {
      // Window closed short-handed.
      for (const entry of result.entries) {
        io.to(entry.socketId).emit('queue:failed', {
          reason: 'Not enough players found. Try again or play vs AI.',
        });
      }
    }
  } catch (err) {
    console.error('[matchmaking] sweep failed:', err);
  }
}

let sweepTimer: NodeJS.Timeout | null = null;

/**
 * Begin this process's matchmaking sweep. Replaces the single in-process
 * setTimeout, which only ever saw its own dyno's queue. Safe to call once per
 * process; call it after Redis is connected.
 */
export function startMatchmakingSweeper(io: Server): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    void sweepMatchmaking(io);
  }, QUEUE_SWEEP_MS);
  sweepTimer.unref();
}

export function stopMatchmakingSweeper(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

/** Set up and start a ranked room for players already claimed off the queue. */
async function startMatchmakingGame(io: Server, players: QueueEntry[]): Promise<void> {
  if (players.length === 0) return;

  // The random suffix matters now that games start on more than one process:
  // a bare timestamp can collide when two dynos start a game in the same ms,
  // and a collision would put two games behind one room key.
  const roomId = `ranked_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const room: Room = {
    id: roomId,
    players: players.map((p) => ({
      socketId: p.socketId,
      playerId: p.playerId,
      name: p.playerName,
      avatarId: p.avatarId,
      colourHex: p.colourHex,
      cardBackId: p.cardBackId,
      cardFaceId: p.cardFaceId,
      isAI: false,
    })),
    maxPlayers: TARGET_PLAYERS,
    status: 'playing',
    state: null,
    isRanked: true,
    turnDuration: 30,
  };

  const aiNames = ['Alex', 'Jordan', 'Casey', 'Morgan'];
  const aiAvatars = ['avatar_03', 'avatar_06', 'avatar_11', 'avatar_14'];
  const aiColours = ['#E24B4A', '#639922', '#7F77DD', '#EF9F27'];

  while (room.players.length < TARGET_PLAYERS) {
    const aiIndex = room.players.filter((p) => p.isAI).length;
    room.players.push({
      socketId: `ai_${aiIndex}`,
      playerId: `ai_${aiIndex}`,
      name: aiNames[aiIndex] ?? `AI ${aiIndex + 1}`,
      avatarId: aiAvatars[aiIndex] ?? 'avatar_01',
      colourHex: aiColours[aiIndex] ?? '#378ADD',
      isAI: true,
    });
  }

  await updateRoom(room);

  for (const p of players) {
    // socketsJoin() reaches the socket through the Redis adapter wherever it is
    // connected; io.sockets.sockets.get() only ever finds local sockets, so a
    // matched player on another dyno never joined the room or saw the game.
    io.in(p.socketId).socketsJoin(roomId);
    await setSocketRoom(p.socketId, roomId);
  }

  const state = initGameState(room);
  const timedState = withTimer(state);
  const updatedRoom: Room = { ...room, state: timedState };
  await updateRoom(updatedRoom);

  io.to(roomId).emit('queue:matched', {
    roomId,
    players: room.players.map((p) => ({
      id: p.playerId,
      name: p.name,
      avatarId: p.avatarId,
      colourHex: p.colourHex,
      isAI: p.isAI ?? false,
    })),
  });

  setTimeout(async () => {
    const r = await getRoom(roomId);
    if (!r || !r.state) return;
    io.to(roomId).emit('game:state', { state: r.state });
    startTurnTimer(roomId, io);
    handleRankedAITurn(roomId, io);
  }, 3000);

  // Players still queued now that this table has filled up. Another full table
  // can start at once; anything short of that gets a fresh wait window instead
  // of an instant undersized game with no window pending — per GAME_RULES.md,
  // Quick Play waits up to 60 seconds for up to 4 players before filling the
  // remaining slots with AI.
  if (!(await tryStartFullGame(io))) {
    await armMatchmakingTimer(io, true);
  }
}

async function handleRankedAITurn(roomId: string, io: Server): Promise<void> {
  const room = await getRoom(roomId);
  if (!room || !room.state || !room.isRanked) return;

  const currentPlayer = room.state.players[room.state.currentPlayerIndex];
  if (!currentPlayer) return;
  const roomPlayer = room.players.find((p) => p.playerId === currentPlayer.id);
  if (!roomPlayer?.isAI) return;

  await new Promise((resolve) => setTimeout(resolve, 1500 + Math.random() * 1000));

  const freshRoom = await getRoom(roomId);
  if (!freshRoom || !freshRoom.state) return;
  const fresh = freshRoom.state;
  const freshPlayer = fresh.players[fresh.currentPlayerIndex];
  if (!freshPlayer || freshPlayer.id !== currentPlayer.id) return;

  const move = pickAIMove(fresh);
  let newState: GameState;
  if (move === 'draw') {
    const drawCount = fresh.pendingPickup > 0 ? fresh.pendingPickup : 1;
    const isVoluntary = drawCount === 1 && fresh.pendingPickup === 0;
    const drawnState = drawCard(drawCount, fresh, isVoluntary);
    newState = advanceTurn(drawnState);
  } else {
    const declaredSuit = move.some((c) => c.rank === 'A')
      ? getBestSuit(freshPlayer.hand)
      : null;
    const playedState = applyPlay(move, declaredSuit, fresh);
    if (playedState.currentPlayerHasActed && playedState.phase !== 'game-over') {
      newState = advanceTurn(playedState);
    } else {
      newState = playedState;
    }
  }

  newState = newState.phase === 'game-over' ? newState : withTimer(newState);
  const updated: Room = { ...freshRoom, state: newState, status: newState.phase === 'game-over' ? 'finished' : 'playing' };
  await updateRoom(updated);
  io.to(roomId).emit('game:state', { state: newState });

  if (newState.phase === 'game-over') return;

  clearTurnTimer(roomId);
  startTurnTimer(roomId, io);
  // If next player is also AI, handle their turn
  handleRankedAITurn(roomId, io);
}

function getBestSuit(hand: Card[]): Suit {
  const counts: Record<string, number> = {};
  hand.forEach((c) => { counts[c.suit] = (counts[c.suit] ?? 0) + 1; });
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return (best?.[0] ?? 'hearts') as Suit;
}

export function registerGameHandlers(io: Server, socket: Socket): void {
  // room:create — { maxPlayers: 2 | 3 | 4, name, userId?, colourHex?, avatarId?, cardBackId?, cardFaceId?, turnDuration? }
  socket.on('room:create', async (data: { maxPlayers: 2 | 3 | 4; name: string; userId?: string; colourHex?: string; avatarId?: string; cardBackId?: string; cardFaceId?: string; turnDuration?: number }) => {
    try {
      const maxPlayers = data.maxPlayers ?? 4;
      const name = data.name ?? 'Player';
      const turnDuration = data.turnDuration ?? 30;
      const room = await createRoom(maxPlayers, turnDuration);
      const joined = await joinRoom(room.id, socket.id, name, data.userId, data.colourHex, data.avatarId, data.cardBackId, data.cardFaceId);
      if (joined instanceof Error) {
        socket.emit('game:error', { message: joined.message });
        return;
      }
      socket.join(room.id);
      await setSocketRoom(socket.id, room.id);
      socket.emit('room:joined', { roomId: joined.id, room: { ...joined, turnDuration: joined.turnDuration } });
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // room:join — { roomId, name, userId?, colourHex?, avatarId?, cardBackId?, cardFaceId? }
  socket.on('room:join', async (data: { roomId: string; name: string; userId?: string; colourHex?: string; avatarId?: string; cardBackId?: string; cardFaceId?: string }) => {
    try {
      const result = await joinRoom(data.roomId, socket.id, data.name, data.userId, data.colourHex, data.avatarId, data.cardBackId, data.cardFaceId);
      if (result instanceof Error) {
        socket.emit('game:error', { message: result.message });
        return;
      }
      socket.join(data.roomId);
      await setSocketRoom(socket.id, data.roomId);
      socket.emit('room:joined', { roomId: result.id, room: { ...result, turnDuration: result.turnDuration } });
      socket.to(data.roomId).emit('room:updated', { room: { ...result, turnDuration: result.turnDuration } });
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // room:start — host triggers game start
  socket.on('room:start', async (data: { roomId: string }) => {
    try {
      const room = await getRoom(data.roomId);
      if (!room) {
        socket.emit('game:error', { message: 'Room not found' });
        return;
      }
      if (room.players.length < 2) {
        socket.emit('game:error', { message: 'Need at least 2 players to start' });
        return;
      }
      const state = initGameState(room);
      const timedState = withTimer(state);
      const updated: Room = { ...room, state: timedState, status: 'playing' };
      await updateRoom(updated);
      io.to(data.roomId).emit('game:state', { state: timedState });
      startTurnTimer(data.roomId, io);
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // game:play — { roomId, cards: Card[], declaredSuit?: Suit }
  socket.on('game:play', async (data: { roomId: string; cards: Card[]; declaredSuit?: Suit }) => {
    try {
      const room = await getRoom(data.roomId);
      if (!room || !room.state) {
        socket.emit('game:error', { message: 'No active game in room' });
        return;
      }

      const currentPlayer = room.state.players[room.state.currentPlayerIndex];
      const roomPlayer = room.players.find((p) => p.socketId === socket.id);
      if (!roomPlayer || currentPlayer?.id !== roomPlayer.playerId) {
        socket.emit('game:error', { message: 'Not your turn' });
        return;
      }

      if (!isValidCombo(data.cards, room.state)) {
        socket.emit('game:error', { message: 'Invalid move' });
        return;
      }

      clearTurnTimer(data.roomId);
      const playedState = applyPlay(data.cards, data.declaredSuit ?? null, room.state);

      if (playedState.phase === 'game-over') {
        const updated: Room = { ...room, state: playedState, status: 'finished' };
        await updateRoom(updated);
        io.to(data.roomId).emit('game:state', { state: playedState });
        return;
      }

      const updated: Room = { ...room, state: playedState };
      await updateRoom(updated);
      io.to(data.roomId).emit('game:state', { state: playedState });
      startTurnTimer(data.roomId, io);
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // game:draw — { roomId }
  socket.on('game:draw', async (data: { roomId: string }) => {
    try {
      const room = await getRoom(data.roomId);
      if (!room || !room.state) {
        socket.emit('game:error', { message: 'No active game in room' });
        return;
      }

      const currentPlayer = room.state.players[room.state.currentPlayerIndex];
      const roomPlayer = room.players.find((p) => p.socketId === socket.id);
      if (!roomPlayer || currentPlayer?.id !== roomPlayer.playerId) {
        socket.emit('game:error', { message: 'Not your turn' });
        return;
      }

      clearTurnTimer(data.roomId);
      const drawCount = room.state.pendingPickup > 0 ? room.state.pendingPickup : 1;
      const isVoluntary = drawCount === 1 && room.state.pendingPickup === 0;
      const drawnState = drawCard(drawCount, room.state, isVoluntary);

      const updated: Room = { ...room, state: drawnState };
      await updateRoom(updated);
      io.to(data.roomId).emit('game:state', { state: drawnState });
      startTurnTimer(data.roomId, io);
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // game:end-turn — { roomId }
  socket.on('game:end-turn', async (data: { roomId: string }) => {
    try {
      const room = await getRoom(data.roomId);
      if (!room || !room.state) {
        socket.emit('game:error', { message: 'No active game in room' });
        return;
      }

      const currentPlayer = room.state.players[room.state.currentPlayerIndex];
      const roomPlayer = room.players.find((p) => p.socketId === socket.id);
      if (!roomPlayer || currentPlayer?.id !== roomPlayer.playerId) {
        socket.emit('game:error', { message: 'Not your turn' });
        return;
      }

      if (!room.state.currentPlayerHasActed) {
        socket.emit('game:error', { message: 'Must play or draw before ending turn' });
        return;
      }

      clearTurnTimer(data.roomId);
      const newState = advanceTurn(room.state);
      const timedState = withTimer(newState);
      const updated: Room = { ...room, state: timedState };
      await updateRoom(updated);
      io.to(data.roomId).emit('game:state', { state: timedState });
      startTurnTimer(data.roomId, io);
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // game:declare-suit — { roomId, suit: Suit }
  socket.on('game:declare-suit', async (data: { roomId: string; suit: Suit }) => {
    try {
      const room = await getRoom(data.roomId);
      if (!room || !room.state) {
        socket.emit('game:error', { message: 'No active game in room' });
        return;
      }
      if (room.state.phase !== 'declare-suit') {
        socket.emit('game:error', { message: 'Not in declare-suit phase' });
        return;
      }

      const roomPlayer = room.players.find((p) => p.socketId === socket.id);
      const currentPlayer = room.state.players[room.state.currentPlayerIndex];
      if (!roomPlayer || currentPlayer?.id !== roomPlayer.playerId) {
        socket.emit('game:error', { message: 'Not your turn' });
        return;
      }

      clearTurnTimer(data.roomId);
      const suitState: GameState = {
        ...room.state,
        activeSuit: data.suit,
        phase: 'play',
      };
      const updated: Room = { ...room, state: suitState };
      await updateRoom(updated);
      io.to(data.roomId).emit('game:state', { state: suitState });
      startTurnTimer(data.roomId, io);
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // game:declare-on-cards — { roomId }
  socket.on('game:declare-on-cards', async (data: { roomId: string }) => {
    try {
      const room = await getRoom(data.roomId);
      if (!room || !room.state) {
        socket.emit('game:error', { message: 'No active game in room' });
        return;
      }
      const roomPlayer = room.players.find((p) => p.socketId === socket.id);
      if (!roomPlayer) return;

      clearTurnTimer(data.roomId);
      const { newState, isValid } = declareOnCards(roomPlayer.playerId, room.state);

      const advanced = advanceTurn(newState);
      const timedState = withTimer(advanced);
      const updated: Room = { ...room, state: timedState };
      await updateRoom(updated);

      if (isValid) {
        const playerName = getPlayerName(roomPlayer.playerId, room);
        io.to(data.roomId).emit('game:state', { state: timedState });
        io.to(data.roomId).emit('game:on-cards-declared', {
          playerId: roomPlayer.playerId,
          playerName,
        });
      } else {
        socket.emit('game:false-declaration', { cardsDrawn: 2 });
        io.to(data.roomId).emit('game:state', { state: timedState });
      }

      startTurnTimer(data.roomId, io);
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // room:rejoin — { roomId, playerId }
  socket.on('room:rejoin', async ({ roomId, playerId }: { roomId: string; playerId: string }) => {
    try {
      const room = await getRoom(roomId);
      if (!room) {
        socket.emit('game:error', { message: 'Room no longer exists' });
        return;
      }

      const player = room.players.find((p) => p.playerId === playerId);
      if (!player) {
        socket.emit('game:error', { message: 'Player not found in room' });
        return;
      }

      const updatedRoom: Room = {
        ...room,
        players: room.players.map((p) =>
          p.playerId === playerId ? { ...p, socketId: socket.id } : p
        ),
      };
      await updateRoom(updatedRoom);
      await setSocketRoom(socket.id, roomId);
      socket.join(roomId);

      if (updatedRoom.state) {
        socket.emit('game:state', { state: updatedRoom.state });
      }
      socket.emit('room:rejoined', { roomId });
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // room:leave — voluntary leave (in-game or waiting room)
  socket.on('room:leave', async ({ roomId, playerId }: { roomId: string; playerId: string }) => {
    try {
      const room = await getRoom(roomId);
      if (!room) return;

      const leavingPlayer = room.players.find((p) => p.playerId === playerId);
      const playerName = leavingPlayer?.name ?? playerId.slice(0, 8);

      if (room.status !== 'playing' || !room.state) {
        const updated = await leaveRoom(roomId, socket.id);
        await removeSocketRoom(socket.id);
        if (updated.players.length === 0) {
          clearTurnTimer(roomId);
        } else {
          io.to(roomId).emit('room:updated', { room: updated });
        }
      } else {
        const gameState = room.state;
        const leavingGamePlayer = gameState.players.find((p) => p.id === playerId);

        let updatedState = gameState;
        if (leavingGamePlayer && leavingGamePlayer.hand.length > 0) {
          const newDeck = shuffleDeck([...gameState.deck, ...leavingGamePlayer.hand]);
          updatedState = {
            ...gameState,
            deck: newDeck,
            players: gameState.players.filter((p) => p.id !== playerId),
          };
        } else {
          updatedState = {
            ...gameState,
            players: gameState.players.filter((p) => p.id !== playerId),
          };
        }

        if (updatedState.players.length === 1) {
          const winner = updatedState.players[0]!;
          const lastPlace = updatedState.placements.length + 1;
          const finalPlacements = [...updatedState.placements, { playerId: winner.id, place: lastPlace }];
          updatedState = { ...updatedState, phase: 'game-over', winnerId: winner.id, placements: finalPlacements };
          await updateRoom({ ...room, state: updatedState });
          io.to(roomId).emit('game:state', { state: updatedState });
          io.to(roomId).emit('game:over', { winnerId: winner.id, placements: updatedState.placements });
        } else if (updatedState.players.length === 0) {
          await leaveRoom(roomId, socket.id);
        } else {
          await updateRoom({ ...room, state: updatedState });
          io.to(roomId).emit('game:state', { state: updatedState });
          io.to(roomId).emit('game:player-left', { playerId, playerName });
        }

        await removeSocketRoom(socket.id);
      }

      socket.leave(roomId);
    } catch (err) {
      socket.emit('game:error', { message: (err as Error).message });
    }
  });

  // game:reaction — { roomId, playerId, reactionId }
  socket.on('game:reaction', (data: { roomId: string; playerId: string; reactionId: string }) => {
    io.to(data.roomId).emit('game:reaction', { playerId: data.playerId, reactionId: data.reactionId });
  });

  // game:chat — { messageId, messageText }
  socket.on('game:chat', async ({ messageText }: { messageId: string; messageText: string }) => {
    try {
      const room = await getRoomBySocket(socket.id);
      if (!room) return;
      const player = room.players.find((p) => p.socketId === socket.id);
      if (!player) return;
      io.to(room.id).emit('game:chat-received', {
        playerId: player.playerId,
        playerName: player.name,
        messageText,
      });
    } catch (err) {
      // chat errors are non-critical — swallow silently
    }
  });

  // queue:join — { playerId, playerName, avatarId, colourHex, cardBackId?, cardFaceId? }
  socket.on('queue:join', async ({ playerId, playerName, avatarId, colourHex, cardBackId, cardFaceId }: {
    playerId: string; playerName: string; avatarId: string; colourHex: string; cardBackId?: string; cardFaceId?: string;
  }) => {
    try {
      const entry: QueueEntry = {
        socketId: socket.id,
        playerId,
        playerName,
        avatarId,
        colourHex,
        cardBackId: cardBackId ?? 'back_00',
        cardFaceId: cardFaceId ?? 'face_00',
        joinedAt: Date.now(),
      };

      // Enqueueing also arms the shared wait window if the queue was empty.
      const { added, position } = await enqueuePlayer(entry, QUEUE_WAIT_MS);
      if (!added) return;  // already queued

      socket.emit('queue:joined', { position, waitTime: QUEUE_WAIT_MS });
      await broadcastQueueUpdate(io);

      // A full table starts immediately. Otherwise the window runs out and
      // whichever process sweeps it first fills the empty slots with AI.
      await tryStartFullGame(io);
    } catch (err) {
      console.error('[queue:join] error:', err);
      socket.emit('game:error', { message: 'Could not join the matchmaking queue' });
    }
  });

  // queue:leave
  socket.on('queue:leave', async () => {
    try {
      const { removed } = await removePlayer(socket.id);
      if (removed) await broadcastQueueUpdate(io);
    } catch (err) {
      console.error('[queue:leave] error:', err);
    }
  });

  // disconnect
  socket.on('disconnect', async () => {
    // Remove from the matchmaking queue if present
    try {
      const { removed } = await removePlayer(socket.id);
      if (removed) await broadcastQueueUpdate(io);
    } catch (err) {
      console.error('[disconnect] queue cleanup failed:', err);
    }

    try {
      const room = await getRoomBySocket(socket.id);
      await removeSocketRoom(socket.id);
      if (!room) return;

      const player = room.players.find((p) => p.socketId === socket.id);
      if (!player) return;

      if (room.status === 'waiting') {
        const updated = await leaveRoom(room.id, socket.id);
        if (updated.players.length === 0) {
          clearTurnTimer(room.id);
        } else {
          io.to(room.id).emit('room:updated', { room: updated });
        }
        return;
      }

      // Game in progress — soft disconnect.
      io.to(room.id).emit('game:player-disconnected', {
        playerId: player.playerId,
        playerName: player.name,
      });
    } catch (err) {
      console.error('[disconnect] error:', err);
    }
  });
}
