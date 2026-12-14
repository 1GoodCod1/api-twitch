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
  // Только POST: сырой body для HMAC Twitch EventSub. GET на тот же путь — без raw (GET /webhooks/twitch/eventsub).
  const eventsubPath = '/webhooks/twitch/eventsub';
  expressApp.use(
    eventsubPath,
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (req.method !== 'POST') {
        return next();
      }
      express.raw({ type: '*/*', limit: BODY_SIZE_LIMIT })(req, res, (err?: unknown) => {
        if (err) return next(err);
        const buf = req.body as Buffer;
        (req as express.Request & { rawBody: Buffer }).rawBody = buf;
        try {
          req.body = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
        } catch {
          req.body = {};
        }
        next();
      });
    },
  );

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
        sameSite: 'lax',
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
