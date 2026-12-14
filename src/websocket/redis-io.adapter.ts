import { IoAdapter } from '@nestjs/platform-socket.io';
import { ServerOptions } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { buildRedisConnectionOptions, isSentinelMode } from '../redis/redis-connection.util.js';

export class RedisIoAdapter extends IoAdapter {
  private adapterConstructor: any;
  private readonly logger = new Logger(RedisIoAdapter.name);

  constructor(
    private app: any,
    private configService: ConfigService,
  ) {
    super(app);
  }

  async connectToRedis(): Promise<void> {
    // standalone или Sentinel (HA) — общий билдер, чтобы адаптер переключался при failover'е.
    const base = buildRedisConnectionOptions(this.configService);
    this.logger.log(
      isSentinelMode(this.configService)
        ? 'Connecting Socket.IO Redis adapter via Sentinel...'
        : `Connecting Socket.IO Redis adapter to ${base.host}:${base.port}...`,
    );

    try {
      const options = { ...base, retryStrategy: (times: number) => Math.min(times * 100, 3000) };
      const pubClient = new Redis(options);
      const subClient = pubClient.duplicate();

      pubClient.on('error', (err) => this.logger.error('Redis Adapter PubClient Error', err));
      subClient.on('error', (err) => this.logger.error('Redis Adapter SubClient Error', err));

      this.adapterConstructor = createAdapter(pubClient, subClient);
      this.logger.log('Socket.IO Redis adapter connected');
    } catch (err) {
      this.logger.warn(
        `Socket.IO Redis adapter connection failed (horizontal scaling disabled): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  createIOServer(port: number, options?: ServerOptions): any {
    const server = super.createIOServer(port, options);
    server.adapter(this.adapterConstructor);
    return server;
  }
}
