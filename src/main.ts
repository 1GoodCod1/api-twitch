import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import type express from 'express';
import { AppModule } from './app.module.js';
import { bootstrapLogger } from './bootstrap/bootstrap.logger.js';
import { registerProcessHandlers } from './bootstrap/register-process-handlers.js';
import { resolveAppSecrets } from './bootstrap/resolve-app-secrets.js';
import { resolveCorsOrigins } from './bootstrap/resolve-cors-origins.js';
import { setupExpressMiddleware } from './bootstrap/setup-express-middleware.js';
import { setupTrustProxy } from './bootstrap/setup-trust-proxy.js';
import { RedisIoAdapter } from './websocket/redis-io.adapter.js';
import { probeSentinelOrFallback } from './redis/redis-connection.util.js';

async function bootstrap(): Promise<void> {
  const startedAt = Date.now();

  // HA-fallback: если Sentinel недоступен при старте — снимаем REDIS_SENTINELS,
  // и весь стек поднимется на standalone REDIS_HOST (до создания Nest-приложения).
  await probeSentinelOrFallback(new Logger('RedisBootstrap'));

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    bufferLogs: true,
  });

  const config = app.get(ConfigService);
  const isProd = config.get<boolean>('app.isProd') ?? false;
  const port = config.get<number>('app.port') ?? 3000;
  const expressApp = app.getHttpAdapter().getInstance() as express.Express;

  setupTrustProxy(expressApp, isProd);

  const { sessionSecret } = resolveAppSecrets(config, isProd);
  setupExpressMiddleware(expressApp, sessionSecret, isProd);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  const corsOrigins = resolveCorsOrigins(config);
  app.enableCors({
    origin: corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Range'],
    exposedHeaders: ['Content-Range', 'X-Total-Count'],
  });

  app.enableShutdownHooks();
  registerProcessHandlers(app);

  const redisIoAdapter = new RedisIoAdapter(app, config);
  await redisIoAdapter.connectToRedis();
  app.useWebSocketAdapter(redisIoAdapter);

  await app.listen(port);

  const elapsedMs = Date.now() - startedAt;
  bootstrapLogger.log(`Application running on http://localhost:${port} (${elapsedMs} ms)`);
  bootstrapLogger.log(`Mode: ${isProd ? 'production' : 'development'}`);
  bootstrapLogger.log(`CORS origins: ${corsOrigins.join(', ') || '(none)'}`);
  bootstrapLogger.log(`Admin API: http://localhost:${port}/admin`);
}

bootstrap().catch((err: unknown) => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  bootstrapLogger.error(`Failed to start application: ${msg}`);
  process.exit(1);
});
