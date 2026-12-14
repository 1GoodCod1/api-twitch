import type { Streamer } from '@prisma/client';
import type { SessionAssistantActor } from '../auth/types/streamer-access-jwt.types.js';

declare global {
  namespace Express {
    /** После JwtStrategy / Twitch OAuth в `req.user` лежит стример из Prisma; у ассистента добавлен `__sessionActor`. */
    interface User extends Streamer {
      access_token?: string;
      __sessionActor?: SessionAssistantActor;
    }
  }
}

export {};
