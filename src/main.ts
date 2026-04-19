import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import helmet from 'helmet';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  const configService = app.get(ConfigService);
  const expressApp = app.getHttpAdapter().getInstance();
  const isProd = configService.get<boolean>('app.isProd') ?? false;

  // За реверс-прокси (nginx/cloudflare) доверяем ближайшему хопу, иначе X-Forwarded-For можно подделать.
  // В dev (без прокси) trust proxy отключён — берём socket.remoteAddress.
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy) {
    const n = Number(trustProxy);
    expressApp.set('trust proxy', Number.isFinite(n) ? n : trustProxy);
  } else if (isProd) {
    expressApp.set('trust proxy', 1);
  }

  expressApp.use(express.json({ limit: '1mb' }));
  expressApp.use(express.urlencoded({ extended: true, limit: '1mb' }));
  expressApp.use(cookieParser());

  // OAuth 2.0 (passport-oauth2) требует session для хранения state.
  // В prod SESSION_SECRET обязателен; в dev допускаем JWT_SECRET как fallback.
  const sessionSecretRaw = configService.get<string>('SESSION_SECRET') || configService.get<string>('JWT_SECRET');
  if (isProd && (!sessionSecretRaw || sessionSecretRaw.length < 32)) {
    throw new Error('SESSION_SECRET must be set and at least 32 characters in production');
  }
  const sessionSecret = sessionSecretRaw || 'dev-session-secret-min-32-characters';
  expressApp.use(
    session({
      secret: sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        secure: isProd,
        httpOnly: true,
        sameSite: isProd ? 'strict' : 'lax',
        maxAge: 10 * 60 * 1000, // 10 min — только для OAuth state
      },
    }),
  );

  // Helmet для защиты HTTP headers
  expressApp.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https:'],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));

  const port = configService.get<number>('PORT') || 3000;

  const jwtSecret = configService.get<string>('JWT_SECRET');
  if (isProd && (!jwtSecret || jwtSecret.length < 32)) {
    throw new Error('JWT_SECRET must be set and at least 32 characters in production');
  }
  if (!isProd && !jwtSecret) {
    console.warn('⚠ JWT_SECRET is not set — set it in production!');
  }

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const frontendUrl = configService.get<string>('FRONTEND_URL') || 'http://localhost:3001';
  app.enableCors({
    origin: frontendUrl,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Range'],
    exposedHeaders: ['Content-Range', 'X-Total-Count'],
  });

  app.enableShutdownHooks();

  await app.listen(port);
  console.log(`🚀 Application is running on: http://localhost:${port}`);
  console.log(`📋 Admin API: http://localhost:${port}/admin`);
}

bootstrap();
