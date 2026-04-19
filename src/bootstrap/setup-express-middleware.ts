import express from 'express';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import helmet from 'helmet';
import {
  BODY_SIZE_LIMIT,
  SESSION_COOKIE_MAX_AGE_MS,
  SESSION_COOKIE_NAME,
} from './bootstrap.constants.js';

export function setupExpressMiddleware(
  expressApp: express.Express,
  sessionSecret: string,
  isProd: boolean,
): void {
  expressApp.use(express.json({ limit: BODY_SIZE_LIMIT }));
  expressApp.use(express.urlencoded({ extended: true, limit: BODY_SIZE_LIMIT }));
  expressApp.use(cookieParser());

  expressApp.use(
    session({
      name: SESSION_COOKIE_NAME,
      secret: sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        secure: isProd,
        httpOnly: true,
        sameSite: isProd ? 'strict' : 'lax',
        maxAge: SESSION_COOKIE_MAX_AGE_MS,
      },
    }),
  );

  expressApp.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          scriptSrc: ["'self'"],
          imgSrc: ["'self'", 'data:', 'https:'],
          connectSrc: ["'self'", 'wss:', 'https:'],
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );
}
