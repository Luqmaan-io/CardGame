import { redisClient } from '../lib/redis';
import {
  enqueuePlayer,
  removePlayer,
  listQueue,
  getQueueLength,
  getDeadline,
  armDeadline,
  claimBatch,
  resolveDeadline,
  drainQueue,
  QUEUE_KEY,
  ENTRIES_KEY,
  DEADLINE_KEY,
} from '../lib/queueStore';
import { QueueEntry } from '../types';

// These tests run against a real Redis, because the whole point of the store is
// the atomicity Redis provides — a fake would be testing the fake. Start one
// with `redis-server --port 6379` (or point REDIS_URL at it) before running.
// Without a reachable Redis the suite fails loudly rather than passing silently.

const WAIT_MS = 60_000;
const TARGET = 4;
const MIN = 2;

function entry(socketId: string, joinedAt: number, overrides: Partial<QueueEntry> = {}): QueueEntry {
  return {
    socketId,
    playerId: `player-${socketId}`,
    playerName: `Name ${socketId}`,
    avatarId: 'avatar_01',
    colourHex: '#378ADD',
    cardBackId: 'back_00',
    cardFaceId: 'face_00',
    joinedAt,
    ...overrides,
  };
}

/** Write an entry the way another dyno's enqueue would leave it, over its own connection. */
async function enqueueOverConnection(
  client: typeof redisClient,
  e: QueueEntry,
  deadlineAt: number
): Promise<void> {
  await client.zAdd(QUEUE_KEY, { score: e.joinedAt, value: e.socketId });
  await client.hSet(ENTRIES_KEY, e.socketId, JSON.stringify(e));
  await client.set(DEADLINE_KEY, String(deadlineAt), { NX: true });
}

// Connect the command client directly rather than via connectRedis(), which also
// opens the pub/sub connection the Socket.io adapter needs and nothing here does.
beforeAll(async () => {
  await redisClient.connect();
});

afterAll(async () => {
  await drainQueue();
  await redisClient.quit();
});

beforeEach(async () => {
  await drainQueue();
});

describe('enqueuePlayer', () => {
  it('adds a player and reports the queue length and 1-based position', async () => {
    const first = await enqueuePlayer(entry('a', 1_000), WAIT_MS);
    const second = await enqueuePlayer(entry('b', 2_000), WAIT_MS);

    expect(first).toEqual({ added: true, queueLength: 1, position: 1 });
    expect(second).toEqual({ added: true, queueLength: 2, position: 2 });
  });

  it('is a no-op for a socket that is already queued', async () => {
    await enqueuePlayer(entry('a', 1_000), WAIT_MS);
    const again = await enqueuePlayer(entry('a', 5_000), WAIT_MS);

    expect(again.added).toBe(false);
    expect(again.queueLength).toBe(1);
    expect(await getQueueLength()).toBe(1);
  });

  it('arms the wait window on the first join and leaves it alone afterwards', async () => {
    const before = Date.now();
    await enqueuePlayer(entry('a', before), WAIT_MS);
    const armed = await getDeadline();

    expect(armed).toBe(before + WAIT_MS);

    await enqueuePlayer(entry('b', before + 30_000), WAIT_MS);
    expect(await getDeadline()).toBe(armed);
  });

  it('round-trips every field of the entry', async () => {
    const original = entry('a', 1_234, { playerName: 'Zoë', cardBackId: 'back_07' });
    await enqueuePlayer(original, WAIT_MS);

    expect(await listQueue()).toEqual([original]);
  });
});

describe('listQueue', () => {
  it('returns entries oldest-first regardless of insertion order', async () => {
    await enqueuePlayer(entry('late', 3_000), WAIT_MS);
    await enqueuePlayer(entry('early', 1_000), WAIT_MS);
    await enqueuePlayer(entry('mid', 2_000), WAIT_MS);

    expect((await listQueue()).map((e) => e.socketId)).toEqual(['early', 'mid', 'late']);
  });

  it('returns an empty array when nothing is queued', async () => {
    expect(await listQueue()).toEqual([]);
  });
});

describe('removePlayer', () => {
  it('removes the socket and reports what is left', async () => {
    await enqueuePlayer(entry('a', 1_000), WAIT_MS);
    await enqueuePlayer(entry('b', 2_000), WAIT_MS);

    expect(await removePlayer('a')).toEqual({ removed: true, queueLength: 1 });
    expect((await listQueue()).map((e) => e.socketId)).toEqual(['b']);
  });

  it('reports removed: false for a socket that was not queued', async () => {
    await enqueuePlayer(entry('a', 1_000), WAIT_MS);
    expect(await removePlayer('nobody')).toEqual({ removed: false, queueLength: 1 });
  });

  it('keeps the wait window while other players remain', async () => {
    await enqueuePlayer(entry('a', Date.now()), WAIT_MS);
    await enqueuePlayer(entry('b', Date.now()), WAIT_MS);
    const armed = await getDeadline();

    await removePlayer('a');
    expect(await getDeadline()).toBe(armed);
  });

  it('clears the wait window once the queue empties, so the next joiner gets a full one', async () => {
    const t0 = Date.now();
    await enqueuePlayer(entry('a', t0), WAIT_MS);
    await removePlayer('a');

    expect(await getDeadline()).toBeNull();

    const later = t0 + 45_000;
    await enqueuePlayer(entry('b', later), WAIT_MS);
    expect(await getDeadline()).toBe(later + WAIT_MS);
  });

  it('leaves no orphaned entry behind', async () => {
    await enqueuePlayer(entry('a', 1_000), WAIT_MS);
    await removePlayer('a');

    expect(await redisClient.hLen(ENTRIES_KEY)).toBe(0);
  });
});

describe('claimBatch', () => {
  it('returns nothing when fewer than the minimum are queued', async () => {
    await enqueuePlayer(entry('a', 1_000), WAIT_MS);

    expect(await claimBatch(TARGET, MIN)).toEqual([]);
    expect(await getQueueLength()).toBe(1);
  });

  it('pops the oldest `want` players and leaves the rest queued', async () => {
    for (let i = 0; i < 6; i++) {
      await enqueuePlayer(entry(`s${i}`, 1_000 + i), WAIT_MS);
    }

    const claimed = await claimBatch(TARGET, MIN);

    expect(claimed.map((e) => e.socketId)).toEqual(['s0', 's1', 's2', 's3']);
    expect((await listQueue()).map((e) => e.socketId)).toEqual(['s4', 's5']);
  });

  it('pops everyone when fewer than `want` but at least `minimum` are queued', async () => {
    await enqueuePlayer(entry('a', 1_000), WAIT_MS);
    await enqueuePlayer(entry('b', 2_000), WAIT_MS);

    expect((await claimBatch(TARGET, MIN)).map((e) => e.socketId)).toEqual(['a', 'b']);
    expect(await getQueueLength()).toBe(0);
  });

  it('clears the wait window, leaving re-arming to the caller', async () => {
    await enqueuePlayer(entry('a', Date.now()), WAIT_MS);
    await enqueuePlayer(entry('b', Date.now()), WAIT_MS);

    await claimBatch(TARGET, MIN);
    expect(await getDeadline()).toBeNull();
  });

  // The guard that stops two dynos splicing the same players into two rooms.
  // The pop is a single EVAL, and Redis runs EVALs one at a time, so whichever
  // reaches the server first takes the players and the other finds none.
  it('gives a contested batch to exactly one caller', async () => {
    await enqueuePlayer(entry('a', 1_000), WAIT_MS);
    await enqueuePlayer(entry('b', 2_000), WAIT_MS);

    const results = await Promise.all([
      claimBatch(TARGET, MIN),
      claimBatch(TARGET, MIN),
      claimBatch(TARGET, MIN),
    ]);

    const winners = results.filter((r) => r.length > 0);
    expect(winners).toHaveLength(1);
    expect(winners[0]!.map((e) => e.socketId)).toEqual(['a', 'b']);
    expect(await getQueueLength()).toBe(0);
  });

  it('never hands the same player to two batches when several games start at once', async () => {
    for (let i = 0; i < 8; i++) {
      await enqueuePlayer(entry(`s${i}`, 1_000 + i), WAIT_MS);
    }

    const batches = await Promise.all([
      claimBatch(TARGET, MIN),
      claimBatch(TARGET, MIN),
      claimBatch(TARGET, MIN),
    ]);

    const claimed = batches.flat().map((e) => e.socketId);
    expect(new Set(claimed).size).toBe(claimed.length);
    expect(claimed).toHaveLength(8);
  });
});

describe('resolveDeadline', () => {
  it('reports idle on an empty queue', async () => {
    expect(await resolveDeadline(TARGET, MIN, WAIT_MS)).toEqual({ action: 'idle' });
  });

  it('reports waiting while the window is still open', async () => {
    const t0 = Date.now();
    await enqueuePlayer(entry('a', t0), WAIT_MS);

    expect(await resolveDeadline(TARGET, MIN, WAIT_MS)).toEqual({
      action: 'waiting',
      deadline: t0 + WAIT_MS,
    });
    expect(await getQueueLength()).toBe(1);
  });

  it('starts a game when the window closes with enough players', async () => {
    const past = Date.now() - WAIT_MS - 1_000;
    await enqueuePlayer(entry('a', past), WAIT_MS);
    await enqueuePlayer(entry('b', past + 1), WAIT_MS);

    const result = await resolveDeadline(TARGET, MIN, WAIT_MS);

    expect(result.action).toBe('start');
    expect(result.action === 'start' && result.entries.map((e) => e.socketId)).toEqual(['a', 'b']);
    expect(await getQueueLength()).toBe(0);
  });

  it('takes at most `want` players and leaves the rest for the next window', async () => {
    const past = Date.now() - WAIT_MS - 1_000;
    for (let i = 0; i < 6; i++) {
      await enqueuePlayer(entry(`s${i}`, past + i), WAIT_MS);
    }

    const result = await resolveDeadline(TARGET, MIN, WAIT_MS);

    expect(result.action === 'start' && result.entries).toHaveLength(TARGET);
    expect((await listQueue()).map((e) => e.socketId)).toEqual(['s4', 's5']);
  });

  it('abandons the queue when the window closes short-handed', async () => {
    const past = Date.now() - WAIT_MS - 1_000;
    await enqueuePlayer(entry('lonely', past), WAIT_MS);

    const result = await resolveDeadline(TARGET, MIN, WAIT_MS);

    expect(result.action).toBe('abandon');
    expect(result.action === 'abandon' && result.entries.map((e) => e.socketId)).toEqual(['lonely']);
    expect(await getQueueLength()).toBe(0);
  });

  // Each process sweeps on its own interval, so several sweeps land on the same
  // closed window. The deadline is deleted inside the script, so only the first
  // sweep to reach Redis is told to act.
  it('lets exactly one sweep act on a closed window', async () => {
    const past = Date.now() - WAIT_MS - 1_000;
    for (let i = 0; i < 4; i++) {
      await enqueuePlayer(entry(`s${i}`, past + i), WAIT_MS);
    }

    const results = await Promise.all([
      resolveDeadline(TARGET, MIN, WAIT_MS),
      resolveDeadline(TARGET, MIN, WAIT_MS),
      resolveDeadline(TARGET, MIN, WAIT_MS),
    ]);

    expect(results.filter((r) => r.action === 'start')).toHaveLength(1);
    expect(results.filter((r) => r.action === 'abandon')).toHaveLength(0);
  });

  it('only one sweep abandons a short-handed window', async () => {
    const past = Date.now() - WAIT_MS - 1_000;
    await enqueuePlayer(entry('lonely', past), WAIT_MS);

    const results = await Promise.all([
      resolveDeadline(TARGET, MIN, WAIT_MS),
      resolveDeadline(TARGET, MIN, WAIT_MS),
      resolveDeadline(TARGET, MIN, WAIT_MS),
    ]);

    expect(results.filter((r) => r.action === 'abandon')).toHaveLength(1);
  });

  // A process that dies between claiming the window and re-arming it would
  // otherwise leave players queued with no window at all.
  it('re-arms a non-empty queue that has lost its wait window', async () => {
    await enqueuePlayer(entry('a', Date.now()), WAIT_MS);
    await redisClient.del(DEADLINE_KEY);

    const result = await resolveDeadline(TARGET, MIN, WAIT_MS);

    expect(result.action).toBe('waiting');
    expect(await getDeadline()).not.toBeNull();
    expect(await getQueueLength()).toBe(1);
  });

  it('clears a stale window left behind by an empty queue', async () => {
    await redisClient.set(DEADLINE_KEY, String(Date.now() - 1_000));

    expect(await resolveDeadline(TARGET, MIN, WAIT_MS)).toEqual({ action: 'idle' });
    expect(await getDeadline()).toBeNull();
  });
});

describe('armDeadline', () => {
  it('does not move a window that is already armed', async () => {
    const existing = Date.now() + 10_000;
    await redisClient.set(DEADLINE_KEY, String(existing));

    expect(await armDeadline(WAIT_MS)).toBe(existing);
  });

  // This is what gives players left over after a game starts a fresh full
  // window instead of inheriting the deadline of the window that just closed.
  it('replaces an armed window when forced', async () => {
    await redisClient.set(DEADLINE_KEY, String(Date.now() - 1_000));

    const armed = await armDeadline(WAIT_MS, true);

    expect(armed).toBeGreaterThan(Date.now());
    expect(await getDeadline()).toBe(armed);
  });

  it('a forced re-arm reopens a window that had already closed', async () => {
    const past = Date.now() - WAIT_MS - 1_000;
    await enqueuePlayer(entry('leftover', past), WAIT_MS);
    await armDeadline(WAIT_MS, true);

    const result = await resolveDeadline(TARGET, MIN, WAIT_MS);

    expect(result.action).toBe('waiting');
    expect(await getQueueLength()).toBe(1);
  });
});

describe('across two connections', () => {
  // "Two dynos sharing a Redis instance" — one process's queue writes have to be
  // visible to, and claimable by, another's.
  let other: typeof redisClient;

  beforeAll(async () => {
    other = redisClient.duplicate();
    await other.connect();
  });

  afterAll(async () => {
    await other.quit();
  });

  it('matches players who joined through different connections', async () => {
    const t0 = Date.now();
    // Dyno A takes one player...
    await enqueuePlayer(entry('from-a', t0), WAIT_MS);
    // ...and dyno B takes another, over its own connection.
    await enqueueOverConnection(other, entry('from-b', t0 + 10), t0 + 10 + WAIT_MS);

    expect((await listQueue()).map((e) => e.socketId)).toEqual(['from-a', 'from-b']);

    const claimed = await claimBatch(TARGET, MIN);
    expect(claimed.map((e) => e.socketId)).toEqual(['from-a', 'from-b']);
  });

  it('shares one wait window rather than one per connection', async () => {
    const t0 = Date.now();
    await enqueuePlayer(entry('from-a', t0), WAIT_MS);
    const armed = await getDeadline();

    // Dyno B's enqueue must not open a second, later window.
    await enqueueOverConnection(other, entry('from-b', t0 + 30_000), t0 + 30_000 + WAIT_MS);

    expect(await getDeadline()).toBe(armed);
  });

  it('lets a sweep on one connection resolve a window the other opened', async () => {
    const past = Date.now() - WAIT_MS - 1_000;
    await enqueueOverConnection(other, entry('from-b1', past), past + WAIT_MS);
    await enqueueOverConnection(other, entry('from-b2', past + 1), past + WAIT_MS);

    const result = await resolveDeadline(TARGET, MIN, WAIT_MS);

    expect(result.action).toBe('start');
    expect(result.action === 'start' && result.entries.map((e) => e.socketId)).toEqual([
      'from-b1',
      'from-b2',
    ]);
  });

  it('a leave on one connection takes the player out of the other’s view', async () => {
    const t0 = Date.now();
    await enqueuePlayer(entry('from-a', t0), WAIT_MS);
    await enqueueOverConnection(other, entry('from-b', t0 + 10), t0 + 10 + WAIT_MS);

    await other.zRem(QUEUE_KEY, 'from-b');
    await other.hDel(ENTRIES_KEY, 'from-b');

    expect((await listQueue()).map((e) => e.socketId)).toEqual(['from-a']);
  });
});
