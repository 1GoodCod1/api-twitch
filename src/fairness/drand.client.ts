import { fetchBeacon, type ChainClient, type ChainInfo, type RandomnessBeacon } from 'drand-client';

/**
 * Закреплённые параметры сети drand quicknet (League of Entropy, раунд каждые 3 сек).
 * Получены с GET https://api.drand.sh/52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971/info
 */
export const DRAND_QUICKNET_CHAIN_INFO: ChainInfo = {
  public_key:
    '83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a',
  period: 3,
  genesis_time: 1692803367,
  hash: '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971',
  groupHash: 'f477d5c89f21a17c863a7f937c6a6d15859414d2be09cd448d4279af331c5d3e',
  schemeID: 'bls-unchained-g1-rfc9380',
  metadata: {
    beaconID: 'quicknet',
  },
};

export const DRAND_QUICKNET_MIRRORS: readonly string[] = [
  'https://api.drand.sh',
  'https://api2.drand.sh',
  'https://api3.drand.sh',
  'https://drand.cloudflare.com',
];

export interface VerifiedDrandBeacon {
  round: number;
  randomness: string;
  signature: string;
  chainHash: string;
}

export class DrandUnavailableError extends Error {
  constructor(message = 'Маяк случайности drand временно недоступен. Попробуйте ещё раз.') {
    super(message);
    this.name = 'DrandUnavailableError';
  }
}

export class DrandInvalidSignatureError extends Error {
  constructor(message = 'Подпись BLS маяка drand не прошла проверку.') {
    super(message);
    this.name = 'DrandInvalidSignatureError';
  }
}

export interface DrandFetchOptions {
  mirrors?: readonly string[];
  chainInfo?: ChainInfo;
  maxWaitMs?: number;
  requestTimeoutMs?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Самый ранний раунд drand, который выходит не раньше момента atMs. Раунд r выходит в genesis + (r - 1) * period. */
export function firstDrandRoundAtOrAfter(
  atMs: number,
  chainInfo: Pick<ChainInfo, 'genesis_time' | 'period'> = DRAND_QUICKNET_CHAIN_INFO,
): number {
  const sec = atMs / 1000 - chainInfo.genesis_time;
  if (sec <= 0) return 1;
  return Math.ceil(sec / chainInfo.period) + 1;
}

/**
 * Раунд по метке времени фиксации: первый, который выходит после того, как метка точно поставлена.
 * Метка округляет время вниз до секунды, поэтому настоящий момент меньше genTime + 1 с.
 * Правило жёсткое — сервер не выбирает раунд, проверка его пересчитывает.
 */
export function drandRoundForStamp(
  stampedAtMs: number,
  chainInfo: Pick<ChainInfo, 'genesis_time' | 'period'> = DRAND_QUICKNET_CHAIN_INFO,
): number {
  return firstDrandRoundAtOrAfter(stampedAtMs + 1000, chainInfo);
}

/** Запас до раунда, если службы меток не ответили: успеть записать бросок до выхода раунда. */
export const DRAND_MIN_LEAD_MS = 2000;

/** Целевой раунд без метки: самый ранний, который выйдет не раньше чем через minLeadMs. */
export function computeTargetDrandRound(
  nowMs: number = Date.now(),
  chainInfo: Pick<ChainInfo, 'genesis_time' | 'period'> = DRAND_QUICKNET_CHAIN_INFO,
  minLeadMs: number = DRAND_MIN_LEAD_MS,
): number {
  return firstDrandRoundAtOrAfter(nowMs + minLeadMs, chainInfo);
}

/** Время публикации раунда drand в миллисекундах Unix epoch. */
export function drandRoundTimeMs(
  round: number,
  chainInfo: Pick<ChainInfo, 'genesis_time' | 'period'> = DRAND_QUICKNET_CHAIN_INFO,
): number {
  return (chainInfo.genesis_time + (round - 1) * chainInfo.period) * 1000;
}

/**
 * Проверяет BLS-подпись и соответствие randomness == sha256(signature) через drand-client
 * с закреплённой chain info (без сетевых запросов).
 */
export async function verifyQuicknetBeacon(
  beacon: { round: number; randomness: string; signature: string },
  expectedRound: number,
  chainInfo: ChainInfo = DRAND_QUICKNET_CHAIN_INFO,
): Promise<boolean> {
  if (
    !beacon ||
    beacon.round !== expectedRound ||
    typeof beacon.randomness !== 'string' ||
    typeof beacon.signature !== 'string' ||
    !beacon.randomness ||
    !beacon.signature
  ) {
    return false;
  }

  const staticClient: ChainClient = {
    options: {
      disableBeaconVerification: false,
      noCache: true,
      chainVerificationParams: {
        chainHash: chainInfo.hash,
        publicKey: chainInfo.public_key,
      },
    },
    chain: () => ({
      baseUrl: DRAND_QUICKNET_MIRRORS[0],
      info: async () => chainInfo,
    }),
    latest: async () => beacon as RandomnessBeacon,
    get: async () => beacon as RandomnessBeacon,
  };

  try {
    await fetchBeacon(staticClient, expectedRound);
    return true;
  } catch {
    return false;
  }
}

async function fetchRoundFromMirror(
  mirror: string,
  chainHash: string,
  round: number,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<{ round: number; randomness: string; signature: string } | null> {
  const url = `${mirror.replace(/\/+$/, '')}/${chainHash}/public/${round}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      round?: unknown;
      randomness?: unknown;
      signature?: unknown;
    };
    if (
      typeof data?.round !== 'number' ||
      typeof data?.randomness !== 'string' ||
      typeof data?.signature !== 'string' ||
      !data.randomness ||
      !data.signature
    ) {
      return null;
    }
    return {
      round: data.round,
      randomness: data.randomness.toLowerCase(),
      signature: data.signature.toLowerCase(),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Дожидается выхода целевого раунда drand, получает его с зеркал с backoff (~30с)
 * и проверяет подпись BLS на сервере. Никакого тихого отката на локальный счёт.
 */
export async function fetchAndVerifyQuicknetRound(
  targetRound: number,
  opts: DrandFetchOptions = {},
): Promise<VerifiedDrandBeacon> {
  const mirrors = opts.mirrors ?? DRAND_QUICKNET_MIRRORS;
  const chainInfo = opts.chainInfo ?? DRAND_QUICKNET_CHAIN_INFO;
  const maxWaitMs = opts.maxWaitMs ?? 30_000;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 5_000;
  const fetchFn = opts.fetchFn ?? fetch;
  const sleepFn = opts.sleepFn ?? defaultSleep;
  const nowFn = opts.nowFn ?? Date.now;

  const startedAt = nowFn();
  const releaseAtMs = drandRoundTimeMs(targetRound, chainInfo);
  const initialWaitMs = releaseAtMs + 150 - startedAt;
  if (initialWaitMs > 0) {
    await sleepFn(Math.min(initialWaitMs, maxWaitMs));
  }

  const deadline = Math.max(startedAt, releaseAtMs) + maxWaitMs;
  let attempt = 0;
  let sawInvalidSignature = false;

  while (true) {
    for (const mirror of mirrors) {
      const beacon = await fetchRoundFromMirror(
        mirror,
        chainInfo.hash,
        targetRound,
        requestTimeoutMs,
        fetchFn,
      );
      if (!beacon) continue;

      const valid = await verifyQuicknetBeacon(beacon, targetRound, chainInfo);
      if (valid) {
        return {
          round: beacon.round,
          randomness: beacon.randomness,
          signature: beacon.signature,
          chainHash: chainInfo.hash,
        };
      }
      sawInvalidSignature = true;
    }

    const remaining = deadline - nowFn();
    if (remaining <= 0) {
      if (sawInvalidSignature) {
        throw new DrandInvalidSignatureError();
      }
      throw new DrandUnavailableError();
    }

    const backoffMs = Math.min(300 * Math.pow(1.6, attempt), 2_000);
    attempt += 1;
    await sleepFn(Math.min(backoffMs, remaining));
  }
}
