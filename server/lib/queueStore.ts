import { redisClient } from './redis';
import { QueueEntry } from '../types';

// ─── Keys ─────────────────────────────────────────────────────────────────────
// The Quick Play queue lives in Redis so that every dyno sees the same queue.
// Three keys, always passed to the Lua scripts together:
//
//   matchmaking:queue     ZSET  socketId -> joinedAt (ms), so ZRANGE is FIFO
//   matchmaking:entries   HASH  socketId -> JSON-encoded QueueEntry
//   matchmaking:deadline  STR   absolute ms timestamp the wait window closes at
//
// The deadline key replaces the old in-process `matchmakingTimer`: whichever
// process enqueues into an empty queue arms it, and every process sweeps for it.

/** Exported so tests can assert the on-disk layout other processes rely on. */
export const QUEUE_KEY = 'matchmaking:queue';
export const ENTRIES_KEY = 'matchmaking:entries';
export const DEADLINE_KEY = 'matchmaking:deadline';

const SCRIPT_KEYS = [QUEUE_KEY, ENTRIES_KEY, DEADLINE_KEY];

/**
 * Safety net only. The queue is normally drained inside one wait window; this
 * stops entries leaked by a crashed process from living in Redis forever.
 */
const KEY_TTL_MS = 10 * 60 * 1000;

// ─── Lua scripts ──────────────────────────────────────────────────────────────
// Each script is a single atomic step. That is what keeps two dynos from
// splicing the same players into two different rooms: the pop and the deadline
// claim both happen inside one EVAL, so exactly one caller can win them.

/** Add a socket to the queue unless it is already queued; arm the deadline if unset. */
const ENQUEUE_SCRIPT = `
local queueKey, entriesKey, deadlineKey = KEYS[1], KEYS[2], KEYS[3]
local socketId, joinedAt, payload, deadlineAt = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local ttl = tonumber(ARGV[5])

if redis.call('ZSCORE', queueKey, socketId) then
  return { 0, redis.call('ZCARD', queueKey), redis.call('ZRANK', queueKey, socketId) + 1 }
end

redis.call('ZADD', queueKey, joinedAt, socketId)
redis.call('HSET', entriesKey, socketId, payload)
redis.call('SET', deadlineKey, deadlineAt, 'NX', 'PX', ttl)
redis.call('PEXPIRE', queueKey, ttl)
redis.call('PEXPIRE', entriesKey, ttl)

return { 1, redis.call('ZCARD', queueKey), redis.call('ZRANK', queueKey, socketId) + 1 }
`;

/** Remove one socket. Clearing the deadline when the queue empties means the
 *  next player to join an empty queue gets a full fresh window, not a leftover one. */
const REMOVE_SCRIPT = `
local queueKey, entriesKey, deadlineKey = KEYS[1], KEYS[2], KEYS[3]
local socketId = ARGV[1]

local removed = redis.call('ZREM', queueKey, socketId)
redis.call('HDEL', entriesKey, socketId)

local remaining = redis.call('ZCARD', queueKey)
if remaining == 0 then
  redis.call('DEL', deadlineKey)
end

return { removed, remaining }
`;

/** Atomically pop the oldest `want` entries, but only if at least `minimum` are queued. */
const CLAIM_BATCH_SCRIPT = `
local queueKey, entriesKey, deadlineKey = KEYS[1], KEYS[2], KEYS[3]
local want, minimum = tonumber(ARGV[1]), tonumber(ARGV[2])

local total = redis.call('ZCARD', queueKey)
if total < minimum then return {} end

local take = want
if take > total then take = total end

local ids = redis.call('ZRANGE', queueKey, 0, take - 1)
if #ids == 0 then return {} end

local out = {}
for i = 1, #ids do
  local payload = redis.call('HGET', entriesKey, ids[i])
  if payload then out[#out + 1] = payload end
  redis.call('ZREM', queueKey, ids[i])
  redis.call('HDEL', entriesKey, ids[i])
end

redis.call('DEL', deadlineKey)
return out
`;

/**
 * The sweep every process runs. One round trip decides everything:
 *   { 'idle' }                      nothing queued
 *   { 'waiting', deadlineMs }       window still open
 *   { 'start',   ...entries }       window closed with enough players — caller starts a game
 *   { 'abandon', ...entries }       window closed short-handed — caller sends queue:failed
 *
 * The DEL of the deadline happens inside the script, so only one process ever
 * gets 'start' or 'abandon' for a given window; the rest see 'idle'/'waiting'.
 * A non-empty queue with no deadline key re-arms itself, so a process that dies
 * mid-resolution cannot leave players waiting forever.
 */
const RESOLVE_DEADLINE_SCRIPT = `
local queueKey, entriesKey, deadlineKey = KEYS[1], KEYS[2], KEYS[3]
local now = tonumber(ARGV[1])
local want = tonumber(ARGV[2])
local minimum = tonumber(ARGV[3])
local waitMs = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])

local total = redis.call('ZCARD', queueKey)
if total == 0 then
  redis.call('DEL', deadlineKey)
  return { 'idle' }
end

local deadline = redis.call('GET', deadlineKey)
if not deadline then
  local fresh = now + waitMs
  redis.call('SET', deadlineKey, fresh, 'PX', ttl)
  return { 'waiting', tostring(fresh) }
end

if tonumber(deadline) > now then
  return { 'waiting', deadline }
end

redis.call('DEL', deadlineKey)

local action = 'abandon'
local ids
if total >= minimum then
  action = 'start'
  local take = want
  if take > total then take = total end
  ids = redis.call('ZRANGE', queueKey, 0, take - 1)
else
  ids = redis.call('ZRANGE', queueKey, 0, -1)
end

local out = { action }
for i = 1, #ids do
  local payload = redis.call('HGET', entriesKey, ids[i])
  if payload then out[#out + 1] = payload end
  redis.call('ZREM', queueKey, ids[i])
  redis.call('HDEL', entriesKey, ids[i])
end

return out
`;

/** Drain the whole queue and return what was in it. Used on shutdown and by tests. */
const DRAIN_SCRIPT = `
local queueKey, entriesKey, deadlineKey = KEYS[1], KEYS[2], KEYS[3]
local ids = redis.call('ZRANGE', queueKey, 0, -1)
local out = {}
for i = 1, #ids do
  local payload = redis.call('HGET', entriesKey, ids[i])
  if payload then out[#out + 1] = payload end
end
redis.call('DEL', queueKey, entriesKey, deadlineKey)
return out
`;

// ─── Result types ─────────────────────────────────────────────────────────────

export type QueueResolution =
  | { action: 'idle' }
  | { action: 'waiting'; deadline: number }
  | { action: 'start'; entries: QueueEntry[] }
  | { action: 'abandon'; entries: QueueEntry[] };

export interface EnqueueResult {
  /** False when the socket was already queued — callers should treat it as a no-op. */
  added: boolean;
  queueLength: number;
  /** 1-based position in the queue. */
  position: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function run(script: string, args: string[]): Promise<unknown> {
  return redisClient.eval(script, { keys: SCRIPT_KEYS, arguments: args }) as Promise<unknown>;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function parseEntry(raw: unknown): QueueEntry | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const entry = parsed as Partial<QueueEntry>;
    if (typeof entry.socketId !== 'string' || typeof entry.playerId !== 'string') return null;
    return entry as QueueEntry;
  } catch {
    return null;
  }
}

function parseEntries(values: unknown[]): QueueEntry[] {
  const entries: QueueEntry[] = [];
  for (const value of values) {
    const entry = parseEntry(value);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Add a socket to the Quick Play queue. Arms the shared wait window if this is
 * the first player in an empty queue; a socket already queued is left alone.
 */
export async function enqueuePlayer(entry: QueueEntry, waitMs: number): Promise<EnqueueResult> {
  const deadlineAt = entry.joinedAt + waitMs;
  const reply = await run(ENQUEUE_SCRIPT, [
    entry.socketId,
    String(entry.joinedAt),
    JSON.stringify(entry),
    String(deadlineAt),
    String(KEY_TTL_MS),
  ]);
  const [added, queueLength, position] = Array.isArray(reply) ? reply : [0, 0, 0];
  return {
    added: toNumber(added) === 1,
    queueLength: toNumber(queueLength),
    position: toNumber(position),
  };
}

/** Remove a socket from the queue — used by `queue:leave` and by `disconnect`. */
export async function removePlayer(socketId: string): Promise<{ removed: boolean; queueLength: number }> {
  const reply = await run(REMOVE_SCRIPT, [socketId]);
  const [removed, remaining] = Array.isArray(reply) ? reply : [0, 0];
  return { removed: toNumber(removed) === 1, queueLength: toNumber(remaining) };
}

/** Everyone currently queued, oldest first. */
export async function listQueue(): Promise<QueueEntry[]> {
  const ids = await redisClient.zRange(QUEUE_KEY, 0, -1);
  if (ids.length === 0) return [];
  const payloads = await redisClient.hmGet(ENTRIES_KEY, ids);
  return parseEntries(payloads);
}

export async function getQueueLength(): Promise<number> {
  return redisClient.zCard(QUEUE_KEY);
}

/** The absolute ms timestamp the current wait window closes at, if one is armed. */
export async function getDeadline(): Promise<number | null> {
  const raw = await redisClient.get(DEADLINE_KEY);
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Open a wait window. `force` replaces an existing one — that is what gives
 * players left over after a game starts a fresh full window instead of
 * inheriting the deadline of the window that just closed.
 */
export async function armDeadline(waitMs: number, force = false): Promise<number> {
  const deadline = Date.now() + waitMs;
  if (force) {
    await redisClient.set(DEADLINE_KEY, String(deadline), { PX: KEY_TTL_MS });
    return deadline;
  }
  await redisClient.set(DEADLINE_KEY, String(deadline), { NX: true, PX: KEY_TTL_MS });
  return (await getDeadline()) ?? deadline;
}

/**
 * Atomically take the oldest `want` players, but only if at least `minimum` are
 * queued. Returns [] if the queue was too short — so two processes racing to
 * start a game cannot both get the same players.
 */
export async function claimBatch(want: number, minimum: number): Promise<QueueEntry[]> {
  const reply = await run(CLAIM_BATCH_SCRIPT, [String(want), String(minimum)]);
  return Array.isArray(reply) ? parseEntries(reply) : [];
}

/** One sweep of the shared wait window. See RESOLVE_DEADLINE_SCRIPT. */
export async function resolveDeadline(
  want: number,
  minimum: number,
  waitMs: number
): Promise<QueueResolution> {
  const reply = await run(RESOLVE_DEADLINE_SCRIPT, [
    String(Date.now()),
    String(want),
    String(minimum),
    String(waitMs),
    String(KEY_TTL_MS),
  ]);
  if (!Array.isArray(reply) || reply.length === 0) return { action: 'idle' };

  const [action, ...rest] = reply;
  if (action === 'waiting') return { action: 'waiting', deadline: toNumber(rest[0]) };
  if (action === 'start') return { action: 'start', entries: parseEntries(rest) };
  if (action === 'abandon') return { action: 'abandon', entries: parseEntries(rest) };
  return { action: 'idle' };
}

/** Drop the entire queue and the wait window, returning whoever was queued. */
export async function drainQueue(): Promise<QueueEntry[]> {
  const reply = await run(DRAIN_SCRIPT, []);
  return Array.isArray(reply) ? parseEntries(reply) : [];
}
