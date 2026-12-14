import * as crypto from 'crypto';

export const FAIRNESS_ALGORITHM_V1 = 'HMAC-SHA256-52BIT-V1' as const;
export const FAIRNESS_ALGORITHM_V2 = 'DRAND-HMAC-SHA256-V2' as const;
export const FAIRNESS_ALGORITHM = FAIRNESS_ALGORITHM_V2;

export const TWO_POW_52 = 2 ** 52; // 4503599627370496 — точное целое IEEE-754

export interface PoolCandidateInput {
  userId?: string;
  twitchUserId: string;
  twitchUsername: string;
  entryWeight?: number;
  entryMessage?: string | null;
  entryTimestamp?: Date | number | string;
  isEligible?: boolean;
  rejectionReason?: string | null;
}

export interface TicketedPoolEntry {
  userId?: string;
  twitchUserId: string;
  twitchUsername: string;
  entryWeight: number;
  ticketFrom: number;
  ticketTo: number;
  entryMessage: string | null;
  entryTimestamp: Date;
  isEligible: boolean;
  rejectionReason: string | null;
}

export interface CanonicalPoolSnapshot {
  entries: TicketedPoolEntry[];
  totalParticipants: number;
  totalTickets: number;
  canonicalPool: string;
  participantsHash: string;
}

export interface ProvablyFairRollComputation {
  payload: string;
  hmacHex: string;
  sliceHex: string;
  rollDecimal: string;
  winningTicket: number;
}

export interface ProvablyFairRollComputationV2 extends ProvablyFairRollComputation {
  continuationIndex: number;
  chunkIndex: number;
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function hmacSha256Hex(key: string, message: string): string {
  return crypto
    .createHmac('sha256', Buffer.from(key, 'utf8'))
    .update(message, 'utf8')
    .digest('hex');
}

export function generateServerSeedPair(): { serverSeed: string; serverSeedHash: string } {
  const serverSeed = crypto.randomBytes(32).toString('hex');
  const serverSeedHash = sha256Hex(serverSeed);
  return { serverSeed, serverSeedHash };
}

function toTimestampDate(raw?: Date | number | string): Date {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw);
  if (typeof raw === 'string' && raw.length > 0) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date(0);
}

function canonicalKeyOf(c: { twitchUserId: string; twitchUsername: string }): string {
  const id = (c.twitchUserId || '').trim();
  return id.length > 0 ? id : (c.twitchUsername || '').trim().toLowerCase();
}

/**
 * Строит детерминированный пул билетов [1..totalTickets] и его SHA-256 отпечаток.
 * Канонический порядок: время регистрации ASC -> twitchUserId ASC (лексикографически).
 * Строка пула: "twitchUserId:weight|twitchUserId:weight|..." — легко перепроверяется в браузере.
 */
export function buildCanonicalPoolTickets(
  candidates: readonly PoolCandidateInput[],
): CanonicalPoolSnapshot {
  const normalized = candidates.map((c) => ({
    userId: c.userId,
    twitchUserId: (c.twitchUserId || '').trim(),
    twitchUsername: (c.twitchUsername || '').trim() || 'viewer',
    entryWeight: Math.max(1, Math.floor(Number(c.entryWeight) || 1)),
    entryMessage: c.entryMessage ?? null,
    entryTimestamp: toTimestampDate(c.entryTimestamp),
    isEligible: c.isEligible ?? true,
    rejectionReason: c.rejectionReason ?? null,
  }));

  normalized.sort((a, b) => {
    const diff = a.entryTimestamp.getTime() - b.entryTimestamp.getTime();
    if (diff !== 0) return diff;
    const ka = canonicalKeyOf(a);
    const kb = canonicalKeyOf(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const seen = new Set<string>();
  const entries: TicketedPoolEntry[] = [];
  let cursor = 1;

  for (const row of normalized) {
    const key = canonicalKeyOf(row);
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const ticketFrom = cursor;
    const ticketTo = cursor + row.entryWeight - 1;
    cursor = ticketTo + 1;

    entries.push({
      userId: row.userId,
      twitchUserId: row.twitchUserId,
      twitchUsername: row.twitchUsername,
      entryWeight: row.entryWeight,
      ticketFrom,
      ticketTo,
      entryMessage: row.entryMessage,
      entryTimestamp: row.entryTimestamp,
      isEligible: row.isEligible,
      rejectionReason: row.rejectionReason,
    });
  }

  const canonicalPool = entries.map((e) => `${canonicalKeyOf(e)}:${e.entryWeight}`).join('|');
  const participantsHash = sha256Hex(canonicalPool);

  return {
    entries,
    totalParticipants: entries.length,
    totalTickets: cursor - 1,
    canonicalPool,
    participantsHash,
  };
}

/**
 * Legacy V1 формула (сохранена только для обратной совместимости и проверки старых розыгрышей).
 */
export function computeProvablyFairRoll(
  serverSeed: string,
  giveawayId: string,
  participantsHash: string,
  rollIndex: number,
  totalTickets: number,
): ProvablyFairRollComputation {
  if (totalTickets < 1) {
    throw new Error('totalTickets must be >= 1');
  }
  const safeRollIndex = Math.max(1, Math.floor(rollIndex));
  const payload = `${giveawayId}:${participantsHash}:${safeRollIndex}`;
  const hmacHex = hmacSha256Hex(serverSeed, payload);
  const sliceHex = hmacHex.slice(0, 13);
  const rollInt = Number.parseInt(sliceHex, 16);
  const winningTicket = (rollInt % totalTickets) + 1;

  return {
    payload,
    hmacHex,
    sliceHex,
    rollDecimal: String(rollInt),
    winningTicket,
  };
}

/**
 * Алгоритм DRAND-HMAC-SHA256-V2 с честным rejection sampling (без modulo bias):
 *   payload = "${giveawayId}:${participantsHash}:${rollIndex}:${drandRound}:${drandRandomness}"
 *   hmacHex = HMAC-SHA256(serverSeed, payload)
 *   Из каждого 64-символьного hex-дайджеста берём до 4 подряд 52-битных кусков (13 hex).
 *   limit = floor(2^52 / totalTickets) * totalTickets
 *   Первый кусок x < limit -> ticket = (x % totalTickets) + 1.
 *   Если все 4 куска >= limit, продолжаем с HMAC-SHA256(serverSeed, payload + ":" + n), n = 1, 2, ...
 */
export function computeProvablyFairRollV2(params: {
  serverSeed: string;
  giveawayId: string;
  participantsHash: string;
  rollIndex: number;
  drandRound: number;
  drandRandomness: string;
  totalTickets: number;
}): ProvablyFairRollComputationV2 {
  const { serverSeed, giveawayId, participantsHash, drandRound, drandRandomness, totalTickets } =
    params;
  if (!Number.isInteger(totalTickets) || totalTickets < 1 || totalTickets > TWO_POW_52) {
    throw new Error('totalTickets must be an integer in [1, 2^52]');
  }
  const safeRollIndex = Math.max(1, Math.floor(params.rollIndex));
  const payload = `${giveawayId}:${participantsHash}:${safeRollIndex}:${drandRound}:${drandRandomness}`;
  const baseHmacHex = hmacSha256Hex(serverSeed, payload);
  const limit = Math.floor(TWO_POW_52 / totalTickets) * totalTickets;

  for (let n = 0; n < 10_000; n++) {
    const digestHex = n === 0 ? baseHmacHex : hmacSha256Hex(serverSeed, `${payload}:${n}`);
    for (let chunkIndex = 0; chunkIndex < 4; chunkIndex++) {
      const start = chunkIndex * 13;
      const sliceHex = digestHex.slice(start, start + 13);
      const x = Number.parseInt(sliceHex, 16);
      if (x < limit) {
        return {
          payload,
          hmacHex: baseHmacHex,
          sliceHex,
          rollDecimal: String(x),
          winningTicket: (x % totalTickets) + 1,
          continuationIndex: n,
          chunkIndex,
        };
      }
    }
  }

  throw new Error('Rejection sampling exceeded maximum iterations');
}

/** Бинарный поиск владельца билета за O(log N). */
export function findTicketOwner(
  entries: readonly TicketedPoolEntry[],
  winningTicket: number,
): TicketedPoolEntry | null {
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = entries[mid];
    if (winningTicket < entry.ticketFrom) {
      hi = mid - 1;
    } else if (winningTicket > entry.ticketTo) {
      lo = mid + 1;
    } else {
      return entry;
    }
  }
  return null;
}
