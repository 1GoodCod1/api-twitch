import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { Pool, PoolClient } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private pool: Pool;

  constructor() {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      allowExitOnIdle: true,
    });

    pool.on('connect', (client: PoolClient) => {
      try {
        const conn = (
          client as PoolClient & {
            connection?: { stream?: { setKeepAlive?(enable: boolean, delay: number): void } };
          }
        ).connection;
        conn?.stream?.setKeepAlive?.(true, 60_000);
      } catch {
        // ignore
      }
    });

    const adapter = new PrismaPg(pool);

    // В тестовой среде отключаем логирование ошибок, чтобы не засорять вывод
    const isTestEnv = process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID;
    const logLevel = isTestEnv
      ? []
      : process.env.NODE_ENV === 'development'
        ? (['query', 'info', 'warn', 'error'] as const)
        : (['error'] as const);

    super({
      adapter,
      log: logLevel,
    } as ConstructorParameters<typeof PrismaClient>[0]);

    this.pool = pool;
  }

  async onModuleInit() {
    try {
      const connectPromise = this.$connect();
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Database connection timeout')), 5000),
      );
      await Promise.race([connectPromise, timeoutPromise]);
    } catch (error) {
      if (process.env.NODE_ENV === 'production') {
        throw error;
      }
      console.warn('⚠️ Continuing without database connection (development mode)');
    }
  }

  async onModuleDestroy() {
    // Отключаем базу только при полном shutdown (не при hot-reload)
    const isHotReload = process.env.NODE_ENV === 'development';

    if (!isHotReload) {
      try {
        await this.$disconnect();
      } catch {
        // ignore
      }
      if (this.pool) {
        try {
          await this.pool.end();
        } catch {
          // ignore
        }
      }
    }
  }
}
