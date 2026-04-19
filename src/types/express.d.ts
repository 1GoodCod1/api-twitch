import type { Streamer } from '@prisma/client';

declare global {
  namespace Express {
    /** После JwtStrategy / Twitch OAuth в `req.user` лежит стример из Prisma; у OAuth может быть лишний `access_token`. */
    interface User extends Streamer {
      access_token?: string;
    }
  }
}

export {};
