import * as crypto from 'crypto';

export const FAIRNESS_ALGORITHM = 'HMAC-SHA256-52BIT-V1' as const;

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

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function hmacSha256Hex(key: string, message: string): string {
  return crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(message, 'utf8').digest('hex');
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

  const canonicalPool = entries
    .map((e) => `${canonicalKeyOf(e)}:${e.entryWeight}`)
    .join('|');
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
 * Вычисляет победный билет по формуле:
 *   payload = "${giveawayId}:${participantsHash}:${rollIndex}"
 *   hmacHex = HMAC-SHA256(serverSeed, payload)
 *   sliceHex = hmacHex.slice(0, 13)  // 52 бита (безопасное целое IEEE-754 без потери точности)
 *   rollInt = parseInt(sliceHex, 16)
 *   winningTicket = (rollInt % totalTickets) + 1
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

