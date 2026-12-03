import { Card, GameState, Player, Suit } from './types';
import { isPowerCard, isBlackJack } from './types';
import { isValidCombo, isValidPlay } from './validation';
import { canWinNextTurn } from './validation';
import { applyPowerCardEffect } from './effects';
import { reshuffleDiscard, shuffleDeck } from './deck';

function step(direction: GameState['direction']): number {
  return direction === 'clockwise' ? 1 : -1;
}

function seatAfter(index: number, state: GameState): number {
  const count = state.players.length;
  if (count === 0) return 0;
  return ((index + step(state.direction)) % count + count) % count;
}

/**
 * The seat immediately after the current player, in the current direction.
 *
 * Skips from an 8 are deliberately NOT consumed here. An 8 passes the turn to
 * the next player with skipsRemaining intact so they can counter with an 8 of
 * their own (GAME_RULES "8 — Miss a Turn"). A player who cannot or will not
 * counter resolves it with takeSkip().
 */
export function getNextPlayerIndex(state: GameState): number {
  if (state.players.length === 0) return 0;
  return seatAfter(state.currentPlayerIndex, state);
}

export function checkWinCondition(playerId: string, state: GameState): boolean {
  const player = state.players.find((p) => p.id === playerId);
  if (!player) return false;
  return player.hand.length === 0;
}

/**
 * Called after a player empties their hand (non-power card finish).
 * Records their placement, removes them from active players, and either
 * ends the game (≤1 player remaining) or continues play.
 */
export function checkPlayerFinished(playerId: string, state: GameState): GameState {
  const player = state.players.find((p) => p.id === playerId);
  if (!player || player.hand.length > 0) return state;

  const place = state.placements.length + 1;
  const newPlacements = [...state.placements, { playerId, place }];
  const remainingPlayers = state.players.filter((p) => p.id !== playerId);
  // Only 1st place scores a point — GAME_RULES "Scoring": "No points are
  // awarded for position — 2nd, 3rd, and 4th place score nothing."
  const scoredState = place === 1 ? awardWin(playerId, state) : state;

  // Only 1 player left — award last place automatically, game over
  if (remainingPlayers.length === 1) {
    const lastPlace = place + 1;
    const finalPlacements = [...newPlacements, { playerId: remainingPlayers[0]!.id, place: lastPlace }];
    return {
      ...scoredState,
      placements: finalPlacements,
      players: [],
      phase: 'game-over',
      winnerId: newPlacements[0]!.playerId,
    };
  }

  // No players left at all
  if (remainingPlayers.length === 0) {
    return {
      ...scoredState,
      placements: newPlacements,
      players: [],
      phase: 'game-over',
      winnerId: newPlacements[0]!.playerId,
    };
  }

  // Game continues — remove the finished player and re-point currentPlayerIndex
  // at the right *player* (indices shift when the array shrinks).
  const finishedPlayerIndex = state.players.findIndex((p) => p.id === playerId);

  // Which player should hold the turn once the finisher is gone?
  const nextPlayerId =
    finishedPlayerIndex === state.currentPlayerIndex
      // The finisher was the active player — play passes to the following
      // seat in the current direction.
      ? state.players[seatAfter(finishedPlayerIndex, state)]?.id
      // Somebody else finished — the active player keeps the turn.
      : state.players[state.currentPlayerIndex]?.id;

  const resolvedIndex = remainingPlayers.findIndex((p) => p.id === nextPlayerId);
  const newCurrentIndex = resolvedIndex >= 0 ? resolvedIndex : 0;

  return {
    ...scoredState,
    placements: newPlacements,
    players: remainingPlayers,
    winnerId: newPlacements[0]!.playerId,
    currentPlayerIndex: newCurrentIndex,
    currentPlayerHasActed: false,  // reset so the next player can act
    timerStartedAt: null,
    phase: 'play',
  };
}

/**
 * Advance the turn to the next player.
 * Sets phase to 'play', clears currentPlayerHasActed, and clears
 * onCardsDeclarations for the incoming player.
 *
 * skipsRemaining is PRESERVED: the incoming player is "under skip" and may
 * counter with an 8, or resolve it with takeSkip().
 *
 * missNextTurn (the consecutive-draw penalty) is consumed here: a player who
 * owes a missed turn is passed over, and the debt is cleared.
 */
export function advanceTurn(state: GameState): GameState {
  const count = state.players.length;
  if (count === 0) return state;

  let nextIndex = getNextPlayerIndex(state);
  let missNextTurn = state.missNextTurn;

  // Consume own-turn skips. Bounded by player count so a state where every
  // player owes a missed turn cannot loop forever.
  for (let guard = 0; guard < count; guard++) {
    const landed = state.players[nextIndex];
    if (!landed || !missNextTurn.includes(landed.id)) break;
    missNextTurn = missNextTurn.filter((id) => id !== landed.id);
    nextIndex = seatAfter(nextIndex, state);
  }

  const nextPlayer = state.players[nextIndex];
  return {
    ...state,
    currentPlayerIndex: nextIndex,
    phase: 'play',
    timerStartedAt: null,
    currentPlayerHasActed: false,
    missNextTurn,
    onCardsDeclarations: nextPlayer
      ? clearOnCardsDeclarationInner(nextPlayer.id, state.onCardsDeclarations)
      : state.onCardsDeclarations,
  };
}

/**
 * The current player accepts a pending 8 skip: they miss their go.
 * Consumes exactly one skip and passes play on. Any remaining skips carry to
 * the next player, which is how "two 8s = next two players miss" resolves
 * while still letting each of them counter.
 *
 * No card is drawn and the consecutive-draw counter is untouched — a missed
 * turn is not a draw.
 */
export function takeSkip(state: GameState): GameState {
  if (state.skipsRemaining <= 0) return state;
  return advanceTurn({
    ...state,
    skipsRemaining: state.skipsRemaining - 1,
    currentPlayerHasActed: true,
  });
}

/**
 * True when the current player is under a pending 8 skip and so may only
 * play an 8 (or accept the skip via takeSkip).
 */
export function isUnderSkip(state: GameState): boolean {
  return state.skipsRemaining > 0;
}

/**
 * Draw `count` cards for the current player.
 * Does NOT advance the turn — call advanceTurn() after this.
 * Sets currentPlayerHasActed: true.
 * isVoluntary: true for single-card voluntary draws (increments consecutiveDraws counter).
 *              false for penalty draws from 2-stack or black jack (counter unchanged).
 */
export function drawCard(count: number, state: GameState, isVoluntary: boolean = false): GameState {
  let currentState = { ...state };

  const currentPlayer = currentState.players[currentState.currentPlayerIndex];
  if (!currentPlayer) return currentState;

  let drawn: Card[] = [];
  let remaining = count;

  while (remaining > 0) {
    if (currentState.deck.length === 0) {
      const reshuffled = reshuffleDiscard(currentState);
      if (reshuffled.deck.length === 0) {
        break;
      }
      currentState = reshuffled;
    }

    const card = currentState.deck[0];
    if (!card) break;

    drawn.push(card);
    currentState = {
      ...currentState,
      deck: currentState.deck.slice(1),
    };
    remaining--;
  }

  const updatedPlayer: Player = {
    ...currentPlayer,
    hand: [...currentPlayer.hand, ...drawn],
  };

  const updatedPlayers = currentState.players.map((p) =>
    p.id === currentPlayer.id ? updatedPlayer : p
  );

  let newState: GameState = {
    ...currentState,
    players: updatedPlayers,
    pendingPickup: 0,
    pendingPickupType: null,
    phase: 'play',
    currentPlayerHasActed: true,
  };

  // Voluntary single draw — increment consecutive draw counter
  if (isVoluntary && count === 1) {
    const playerId = currentPlayer.id;
    const currentCount = (newState.consecutiveDraws[playerId] ?? 0) + 1;

    if (currentCount >= 5) {
      // 5th consecutive voluntary draw — THIS player misses their own next
      // turn (GAME_RULES "Consecutive Draw Rule"), then the counter resets.
      newState = {
        ...newState,
        consecutiveDraws: { ...newState.consecutiveDraws, [playerId]: 0 },
        missNextTurn: newState.missNextTurn.includes(playerId)
          ? newState.missNextTurn
          : [...newState.missNextTurn, playerId],
      };
    } else {
      newState = {
        ...newState,
        consecutiveDraws: { ...newState.consecutiveDraws, [playerId]: currentCount },
      };
    }
  }

  return newState;
}

/**
 * When a combo contains multiple DIFFERENT power card types, only the last
 * power card's effect applies. Same-type stacking (two 2s, two Kings, etc.)
 * is unaffected — this only resolves conflicts between different types.
 */
export function resolveConflictingEffects(state: GameState, playedCards: Card[]): GameState {
  const powerCards = playedCards.filter(isPowerCard);
  if (powerCards.length <= 1) return state;

  const lastPowerCard = powerCards[powerCards.length - 1]!;
  const otherPowerRanks = new Set(powerCards.slice(0, -1).map((c) => c.rank));

  // Only resolve if there are genuinely different power card types involved
  const hasDifferentTypes = otherPowerRanks.size > 0 && !otherPowerRanks.has(lastPowerCard.rank)
    || (otherPowerRanks.size > 1);

  if (!hasDifferentTypes) return state;

  // Last power card is Ace — clear any pickup from earlier 2s or black Jacks
  if (lastPowerCard.rank === 'A') {
    return { ...state, pendingPickup: 0, pendingPickupType: null };
  }

  // Last power card is 2 or black Jack — clear any active suit from earlier Ace
  if (lastPowerCard.rank === '2' || isBlackJack(lastPowerCard)) {
    return { ...state, activeSuit: null };
  }

  // Last power card is King — clear any active suit from earlier Ace
  if (lastPowerCard.rank === 'K') {
    return { ...state, activeSuit: null };
  }

  // Last power card is 8 — clear any pickup from earlier 2s or black Jacks
  if (lastPowerCard.rank === '8') {
    return { ...state, pendingPickup: 0, pendingPickupType: null };
  }

  return state;
}

/**
 * Apply a valid combo play for the current player.
 * Does NOT advance the turn — call advanceTurn() after this.
 * Sets currentPlayerHasActed: true.
 * Immediately returns game-over state when the win condition is met.
 */
export function applyPlay(
  cards: Card[],
  declaredSuit: Suit | null,
  state: GameState
): GameState {
  const currentPlayer = state.players[state.currentPlayerIndex];
  if (!currentPlayer) throw new Error('No current player.');

  // ── Solo Queen path ─────────────────────────────────────────────────────────
  // Playing a single Queen alone is valid (no combo check needed) — the player
  // draws one card as a penalty and the turn immediately advances.
  const isSoloQueen = cards.length === 1 && cards[0]!.rank === 'Q';
  if (isSoloQueen) {
    const queen = cards[0]!;
    if (!isValidPlay(queen, state)) {
      throw new Error('Invalid solo Queen play.');
    }
    const queenIdx = currentPlayer.hand.findIndex(
      (c) => c.rank === queen.rank && c.suit === queen.suit
    );
    if (queenIdx === -1) throw new Error(`Card not in hand: ${queen.rank} of ${queen.suit}`);
    const newHand = [...currentPlayer.hand];
    newHand.splice(queenIdx, 1);
    const updatedPlayer: Player = { ...currentPlayer, hand: newHand };
    let queenState: GameState = applyMoveSuccess(currentPlayer.id, {
      ...state,
      players: state.players.map((p) => (p.id === currentPlayer.id ? updatedPlayer : p)),
      discard: [...state.discard, queen],
      activeSuit: null,
      skipsRemaining: 0,
      timerStartedAt: null,
      consecutiveDraws: { ...state.consecutiveDraws, [currentPlayer.id]: 0 },
    });
    // Draw one card as penalty for the solo Queen play. Not a voluntary draw —
    // it must not count toward the consecutive-draw rule.
    queenState = drawCard(1, queenState, false);
    // The solo Queen ends the turn immediately. advanceTurn leaves
    // timerStartedAt null; the server/host stamps it when it broadcasts.
    return advanceTurn(queenState);
  }

  if (!isValidCombo(cards, state)) {
    throw new Error('Invalid combo played.');
  }

  // Remove played cards from hand
  const playedSet = [...cards];
  const newHand = [...currentPlayer.hand];
  for (const played of playedSet) {
    const idx = newHand.findIndex(
      (c) => c.rank === played.rank && c.suit === played.suit
    );
    if (idx === -1) throw new Error(`Card not in hand: ${played.rank} of ${played.suit}`);
    newHand.splice(idx, 1);
  }

  const updatedPlayer: Player = { ...currentPlayer, hand: newHand };
  let updatedPlayers = state.players.map((p) =>
    p.id === currentPlayer.id ? updatedPlayer : p
  );

  // Add cards to discard
  let newDiscard = [...state.discard, ...cards];

  // Build intermediate state — reset strike for successful move, reset timer
  let newState: GameState = applyMoveSuccess(currentPlayer.id, {
    ...state,
    players: updatedPlayers,
    discard: newDiscard,
    activeSuit: null,
    skipsRemaining: 0,
    timerStartedAt: null,
    consecutiveDraws: { ...state.consecutiveDraws, [currentPlayer.id]: 0 },
  });

  // Apply power card effects in order
  for (const card of cards) {
    if (isPowerCard(card)) {
      newState = applyPowerCardEffect(card, declaredSuit, newState);
    }
  }

  // Resolve conflicting effects when different power card types appear in the same combo
  newState = resolveConflictingEffects(newState, cards);

  // Check win condition
  const lastCard = cards[cards.length - 1]!;
  const handEmpty = newHand.length === 0;

  if (handEmpty) {
    if (!isPowerCard(lastCard)) {
      // Player finished — record placement, may continue if others remain
      return checkPlayerFinished(currentPlayer.id, {
        ...newState,
        currentPlayerHasActed: true,
      });
    } else {
      // Power card finish — draw 1 card for current player, stay on their turn
      let drawState = { ...newState, currentPlayerIndex: state.currentPlayerIndex };
      if (drawState.deck.length === 0) {
        drawState = reshuffleDiscard(drawState);
      }
      let drawnCard: Card | undefined;
      if (drawState.deck.length > 0) {
        drawnCard = drawState.deck[0];
        drawState = { ...drawState, deck: drawState.deck.slice(1) };
      }
      const handAfterDraw = drawnCard ? [...newHand, drawnCard] : [...newHand];
      const updatedPlayerAfterDraw: Player = { ...currentPlayer, hand: handAfterDraw };
      const playersAfterDraw = drawState.players.map((p) =>
        p.id === currentPlayer.id ? updatedPlayerAfterDraw : p
      );
      return {
        ...drawState,
        players: playersAfterDraw,
        phase: newState.phase === 'declare-suit' ? 'declare-suit' : 'play',
        currentPlayerHasActed: true,
      };
    }
  }

  // Normal play — stay on current player, awaiting end-turn / declaration
  return {
    ...newState,
    phase: newState.phase === 'declare-suit' ? 'declare-suit' : 'play',
    currentPlayerHasActed: true,
  };
}

// ─── Timer / strike helpers ───────────────────────────────────────────────────

/**
 * Called when a player's turn timer expires.
 * Strike 1–2: auto-draw one card, advance turn immediately (no declaration window).
 * Strike 3: kick the player, shuffle their hand into the deck, advance turn.
 * If only one player remains after kick, that player wins immediately.
 */
export function applyTimeout(state: GameState): GameState {
  const currentPlayer = state.players[state.currentPlayerIndex];
  if (!currentPlayer) return state;

  const playerId = currentPlayer.id;
  const currentStrikes = state.timeoutStrikes[playerId] ?? 0;
  const newStrikes = currentStrikes + 1;

  if (newStrikes >= 3) {
    // Kick the player — shuffle their hand into the deck
    const newDeck = shuffleDeck([...state.deck, ...currentPlayer.hand]);
    const remainingPlayers = state.players.filter((p) => p.id !== playerId);

    // Base state after kick, reset that player's strikes
    const kickedStrikes = { ...state.timeoutStrikes };
    delete kickedStrikes[playerId];

    if (remainingPlayers.length === 1) {
      // Last player standing wins
      const winner = remainingPlayers[0]!;
      const scoredState = awardWin(winner.id, {
        ...state,
        deck: newDeck,
        players: remainingPlayers,
        timeoutStrikes: kickedStrikes,
      });
      return {
        ...scoredState,
        phase: 'game-over',
        winnerId: winner.id,
        timerStartedAt: null,
        currentPlayerHasActed: false,
      };
    }

    // The kicked player held the turn, so play passes to the following seat in
    // the current direction. Resolve by player id — array indices shift when
    // the player is removed.
    const nextPlayerId = state.players[seatAfter(state.currentPlayerIndex, state)]?.id;
    const resolvedIndex = remainingPlayers.findIndex((p) => p.id === nextPlayerId);
    const newIndex = resolvedIndex >= 0 ? resolvedIndex : 0;

    const nextPlayer = remainingPlayers[newIndex];

    return {
      ...state,
      deck: newDeck,
      players: remainingPlayers,
      currentPlayerIndex: newIndex,
      phase: 'play',
      timerStartedAt: null,
      timeoutStrikes: kickedStrikes,
      // A pending 8 skip dies with the kicked player's turn.
      skipsRemaining: 0,
      currentPlayerHasActed: false,
      missNextTurn: state.missNextTurn.filter((id) => id !== playerId),
      onCardsDeclarations: nextPlayer
        ? clearOnCardsDeclarationInner(nextPlayer.id, state.onCardsDeclarations)
        : state.onCardsDeclarations,
    };
  }

  // Under a pending 8 skip the player's only legal move was to counter with an
  // 8. Letting the clock run out forfeits that chance: they miss the go and
  // take the strike, but draw nothing — a missed turn is not a draw.
  if (state.skipsRemaining > 0) {
    return takeSkip({
      ...state,
      timeoutStrikes: { ...state.timeoutStrikes, [playerId]: newStrikes },
    });
  }

  // Strike 1 or 2 — draw one card, advance turn immediately (bypass declaration window)
  let drawState: GameState = { ...state };
  if (drawState.deck.length === 0) {
    drawState = reshuffleDiscard(drawState);
  }
  let drawnCard: Card | undefined;
  if (drawState.deck.length > 0) {
    drawnCard = drawState.deck[0];
    drawState = { ...drawState, deck: drawState.deck.slice(1) };
  }
  const newHand = drawnCard
    ? [...currentPlayer.hand, drawnCard]
    : [...currentPlayer.hand];
  const updatedPlayer: Player = { ...currentPlayer, hand: newHand };
  const updatedPlayers = drawState.players.map((p) =>
    p.id === playerId ? updatedPlayer : p
  );

  const withStrikes: GameState = {
    ...drawState,
    players: updatedPlayers,
    pendingPickup: 0,
    pendingPickupType: null,
    skipsRemaining: 0,
    currentPlayerHasActed: true,
    timeoutStrikes: { ...state.timeoutStrikes, [playerId]: newStrikes },
  };

  return advanceTurn(withStrikes);
}

/**
 * Resets the consecutive timeout strike for playerId to 0.
 * Called after any successful valid move.
 */
export function applyMoveSuccess(playerId: string, state: GameState): GameState {
  if ((state.timeoutStrikes[playerId] ?? 0) === 0) return state;
  return {
    ...state,
    timeoutStrikes: { ...state.timeoutStrikes, [playerId]: 0 },
  };
}

/**
 * Declare "I'm on cards" for the current player.
 * Requires: it is currently this player's turn AND currentPlayerHasActed === true.
 * Validates whether the player can actually win next turn via canWinNextTurn.
 * If valid: adds playerId to onCardsDeclarations, returns { newState, isValid: true }.
 * If invalid: draws 2 cards as penalty (without advancing turn), returns { newState, isValid: false }.
 * Does NOT advance the turn — call advanceTurn() after this.
 */
export function declareOnCards(
  playerId: string,
  state: GameState
): { newState: GameState; isValid: boolean } {
  const currentPlayer = state.players[state.currentPlayerIndex];
  if (!currentPlayer || currentPlayer.id !== playerId) {
    throw new Error('Can only declare "on cards" on your own turn.');
  }
  if (!state.currentPlayerHasActed) {
    throw new Error('Must complete your action (play or draw) before declaring.');
  }

  const isValid = canWinNextTurn(playerId, state);

  if (isValid) {
    if (state.onCardsDeclarations.includes(playerId)) {
      // Already declared — idempotent
      return { newState: state, isValid: true };
    }
    const newState: GameState = {
      ...state,
      onCardsDeclarations: [...state.onCardsDeclarations, playerId],
    };
    return { newState, isValid: true };
  }

  // Invalid declaration — draw 2 as penalty (inline, no turn advance)
  let penaltyState = { ...state };
  let drawn: Card[] = [];
  let remaining = 2;
  while (remaining > 0) {
    if (penaltyState.deck.length === 0) {
      const reshuffled = reshuffleDiscard(penaltyState);
      if (reshuffled.deck.length === 0) break;
      penaltyState = reshuffled;
    }
    const card = penaltyState.deck[0];
    if (!card) break;
    drawn.push(card);
    penaltyState = { ...penaltyState, deck: penaltyState.deck.slice(1) };
    remaining--;
  }

  const updatedPlayer: Player = {
    ...currentPlayer,
    hand: [...currentPlayer.hand, ...drawn],
  };
  const updatedPlayers = penaltyState.players.map((p) =>
    p.id === playerId ? updatedPlayer : p
  );

  const newState: GameState = {
    ...penaltyState,
    players: updatedPlayers,
  };
  return { newState, isValid: false };
}

/**
 * Removes playerId from onCardsDeclarations.
 * Called at the start of that player's next turn (internally by advanceTurn).
 */
export function clearOnCardsDeclaration(playerId: string, state: GameState): GameState {
  return {
    ...state,
    onCardsDeclarations: clearOnCardsDeclarationInner(playerId, state.onCardsDeclarations),
  };
}

function clearOnCardsDeclarationInner(playerId: string, declarations: string[]): string[] {
  return declarations.filter((id) => id !== playerId);
}

/**
 * Increments sessionScores[playerId] by 1.
 * Called when a winner is determined.
 */
export function awardWin(playerId: string, state: GameState): GameState {
  const current = state.sessionScores[playerId] ?? 0;
  return {
    ...state,
    sessionScores: { ...state.sessionScores, [playerId]: current + 1 },
  };
}
