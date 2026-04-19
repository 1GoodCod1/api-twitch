import { Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  ThrottlerStorage,
} from '@nestjs/throttler';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';
import { STREAMER_SESSION_COOKIE } from '../constants.js';

type RequestLike = {
  headers?: { authorization?: string };
  cookies?: Record<string, string>;
  ip?: string;
  socket?: { remoteAddress?: string };
};

/**
 * Rate-limit с ключом по userId для авторизованных запросов и по IP для анонимных.
 * Ранее авторизованные пропускались без лимита — один скомпрометированный JWT мог
 * утопить API. Теперь у каждого стримера свой счётчик, глобальный лимит сохраняется.
 */
@Injectable()
export class ThrottlerSkipAuthGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    private readonly jwtService: JwtService,
  ) {
    super(options, storageService, reflector);
  }

  protected override async getTracker(req: unknown): Promise<string> {
    const request = req as RequestLike;
    const token = this.extractToken(request);
    if (token) {
      try {
        const payload = await this.jwtService.verifyAsync<{ sub?: string }>(token);
        if (payload?.sub) return `user:${payload.sub}`;
      } catch {
        /* fall through to IP */
      }
    }
    return request.ip || request.socket?.remoteAddress || 'unknown';
  }

  private extractToken(request: RequestLike): string | null {
    const auth = request.headers?.authorization;
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
    if (bearer) return bearer;
    return request.cookies?.[STREAMER_SESSION_COOKIE] || null;
  }
}
