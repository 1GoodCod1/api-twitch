import { Injectable, NestMiddleware } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';

const TOKEN_REGEX = /^[a-f0-9]{64}$/;

/**
 * Перехватывает `?invite=<token>` на /auth/twitch и сохраняет в session,
 * чтобы после OAuth-колбэка Passport/AuthService мог проверить его и
 * атомарно «погасить» при создании нового Streamer.
 */
@Injectable()
export class CaptureInviteMiddleware implements NestMiddleware {
  use(req: Request, _res: Response, next: NextFunction): void {
    const raw = req.query?.invite;
    const token = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : undefined;
    if (typeof token === 'string' && TOKEN_REGEX.test(token)) {
      const session = req.session as unknown as { inviteToken?: string } | undefined;
      if (session) session.inviteToken = token;
    }
    next();
  }
}
