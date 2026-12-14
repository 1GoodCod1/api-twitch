import { randomUUID } from 'crypto';

/** Минимум клиента ioredis, который нужен замку */
export interface LockRedisClient {
  set(key: string, value: string, mode: 'EX', ttl: number, flag: 'NX'): Promise<string | null>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

// Продлить и снять — только если замок всё ещё наш (по токену)
const RENEW =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export class LockBusyError extends Error {
  constructor(key: string) {
    super(`Lock busy: ${key}`);
    this.name = 'LockBusyError';
  }
}

/**
 * Выполнить fn под замком Redis.
 * Замок продлевается, пока fn работает (долгие броски drand не дают ему истечь посреди выбора),
 * и снимается только своим токеном — чужой замок, взятый после истечения, не трогаем.
 * Если замок занят — LockBusyError.
 */
export async function withRedisLock<T>(
  client: LockRedisClient,
  key: string,
  ttlSec: number,
  fn: () => Promise<T>,
): Promise<T> {
  const token = randomUUID();
  const acquired = await client.set(key, token, 'EX', ttlSec, 'NX');
  if (acquired !== 'OK') throw new LockBusyError(key);

  const timer = setInterval(
    () => {
      void client.eval(RENEW, 1, key, token, ttlSec).catch(() => undefined);
    },
    Math.max(1000, Math.floor((ttlSec * 1000) / 3)),
  );
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    await client.eval(RELEASE, 1, key, token).catch(() => undefined);
  }
}
