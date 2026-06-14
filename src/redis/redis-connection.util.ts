import { Redis, type RedisOptions } from 'ioredis';
import type { ConfigService } from '@nestjs/config';

export function buildRedisConnectionOptions(config: ConfigService): RedisOptions {
  const sentinelsEnv = config.get<string>('REDIS_SENTINELS');
  const password = config.get<string>('REDIS_PASSWORD') || undefined;

  if (sentinelsEnv && sentinelsEnv.trim()) {
    const sentinels = sentinelsEnv
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((hp) => {
        const [host, port] = hp.split(':');
        return { host, port: parseInt(port || '26379', 10) };
      });
    const name = config.get<string>('REDIS_SENTINEL_MASTER') || 'mymaster';
    return {
      sentinels,
      name,
      password,
      sentinelPassword: config.get<string>('REDIS_SENTINEL_PASSWORD') || password,
    };
  }

  return {
    host: config.get<string>('REDIS_HOST') || 'localhost',
    port: config.get<number>('REDIS_PORT') || 6379,
    password,
  };
}

export function isSentinelMode(config: ConfigService): boolean {
  return !!config.get<string>('REDIS_SENTINELS')?.trim();
}


export async function probeSentinelOrFallback(logger?: {
  log: (m: string) => void;
  warn: (m: string) => void;
}): Promise<void> {
  const sentinelsEnv = process.env.REDIS_SENTINELS?.trim();
  if (!sentinelsEnv) return;

  const sentinels = sentinelsEnv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((hp) => {
      const [host, port] = hp.split(':');
      return { host, port: parseInt(port || '26379', 10) };
    });
  const password = process.env.REDIS_PASSWORD || undefined;

  const probe = new Redis({
    sentinels,
    name: process.env.REDIS_SENTINEL_MASTER || 'mymaster',
    password,
    sentinelPassword: process.env.REDIS_SENTINEL_PASSWORD || password,
    lazyConnect: true,
    connectTimeout: 2500,
    sentinelRetryStrategy: () => null, 
    retryStrategy: () => null,
    maxRetriesPerRequest: 1,
  });
  probe.on('error', () => {
    /* глушим ошибки во время probe */
  });

  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('probe timeout')), 4000),
  );
  try {
    await Promise.race([probe.connect().then(() => probe.ping()), timeout]);
    logger?.log('Redis Sentinel доступен — режим HA');
  } catch (err) {
    logger?.warn(
      `Redis Sentinel недоступен (${err instanceof Error ? err.message : String(err)}) — fallback на standalone REDIS_HOST`,
    );
    delete process.env.REDIS_SENTINELS;
  } finally {
    try {
      probe.disconnect();
    } catch {
      /* ignore */
    }
  }
}
