import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { SessionService } from './services/session.service.js';
import { StreamerJwtAuthService } from './streamer-jwt-auth.service.js';
import { STREAMER_SESSION_COOKIE, STREAMER_REFRESH_COOKIE } from './constants.js';
import { getClientIp } from './utils/auth-http.util.js';
import type { StreamerWithSessionActor } from './types/streamer-access-jwt.types.js';

@Injectable()
export class AuthSessionFlowService {
  constructor(
    private configService: ConfigService,
    private sessionService: SessionService,
    private streamerJwt: StreamerJwtAuthService,
  ) {}

  getFrontendBaseUrl(): string {
    return this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001';
  }

  getAdminBaseUrl(): string {
    return this.configService.get<string>('ADMIN_URL') || this.getFrontendBaseUrl();
  }

  isProduction(): boolean {
    return this.configService.get<boolean>('app.isProd') ?? false;
  }

  buildOAuthErrorRedirect(detail?: string, errorCode = 'auth_failed'): string {
    const base = this.getFrontendBaseUrl();
    let url = `${base}/streamer/login?error=${encodeURIComponent(errorCode)}`;
    if (!this.isProduction() && detail) {
      url += `&detail=${encodeURIComponent(detail.slice(0, 400))}`;
    }
    return url;
  }

  async establishSessionAfterOAuth(
    streamer: StreamerWithSessionActor,
    ctx: { ip: string; userAgent: string },
  ): Promise<{
    accessToken: string;
    refreshToken: string;
    atMaxAgeSec: number;
    rtMaxAgeSec: number;
    streamer: ReturnType<StreamerJwtAuthService['login']>['streamer'];
  }> {
    const sessionId = randomUUID();
    const loginResult = this.streamerJwt.login(streamer, sessionId);
    const ownerKey = this.streamerJwt.sessionOwnerKeyForStreamer(streamer);
    await this.sessionService.createSession(sessionId, ownerKey, ctx.ip, ctx.userAgent);
    return {
      accessToken: loginResult.access_token,
      refreshToken: loginResult.refresh_token,
      atMaxAgeSec: this.streamerJwt.getAtMaxAgeSec(),
      rtMaxAgeSec: this.streamerJwt.getRtMaxAgeSec(),
      streamer: loginResult.streamer,
    };
  }

  applyStreamerSessionCookie(res: Response, accessToken: string, atMaxAgeSec: number): void {
    const isProduction = this.isProduction();
    res.cookie(STREAMER_SESSION_COOKIE, accessToken, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'strict' : 'lax',
      path: '/',
      maxAge: atMaxAgeSec * 1000,
    });
  }

  applyRefreshCookie(res: Response, refreshToken: string, rtMaxAgeSec: number): void {
    const isProduction = this.isProduction();
    res.cookie(STREAMER_REFRESH_COOKIE, refreshToken, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'strict' : 'lax',
      path: '/auth/refresh',
      maxAge: rtMaxAgeSec * 1000,
    });
  }

  async logoutAndClearCookie(req: Request, res: Response): Promise<void> {
    try {
      const rtToken = req.cookies?.[STREAMER_REFRESH_COOKIE];
      const atToken = req.cookies?.[STREAMER_SESSION_COOKIE];
      const token = rtToken || atToken;
      if (token) {
        const claims = this.streamerJwt.decodeSessionClaims(token);
        if (claims) {
          const ownerKey =
            claims.actorRole === 'ASSISTANT' && claims.actorTwitchId
              ? `assistant:${claims.sub}:${claims.actorTwitchId}`
              : claims.sub;
          await this.sessionService.terminateSession(claims.jti, ownerKey);
        }
      }
    } catch {
      // игнорируем, cookie всё равно очистим
    }
    const isProduction = this.isProduction();
    const baseCookieOpts = {
      httpOnly: true,
      secure: isProduction,
      sameSite: (isProduction ? 'strict' : 'lax') as 'strict' | 'lax',
    };
    res.clearCookie(STREAMER_SESSION_COOKIE, { ...baseCookieOpts, path: '/' });
    res.clearCookie(STREAMER_REFRESH_COOKIE, { ...baseCookieOpts, path: '/auth/refresh' });
    res.clearCookie(STREAMER_REFRESH_COOKIE, { ...baseCookieOpts, path: '/' });
  }

  async rotateSession(
    req: Request,
    streamer: StreamerWithSessionActor,
  ): Promise<{
    streamer: ReturnType<StreamerJwtAuthService['login']>['streamer'];
    accessToken: string;
    refreshToken: string;
    atMaxAgeSec: number;
    rtMaxAgeSec: number;
  }> {
    const oldToken =
      req.cookies?.[STREAMER_REFRESH_COOKIE] ?? req.cookies?.[STREAMER_SESSION_COOKIE];
    const oldClaims = this.streamerJwt.decodeSessionClaims(oldToken);
    const oldSessionId = oldClaims?.jti;

    const newSessionId = randomUUID();
    const ip = getClientIp(req);
    const userAgent = req.headers['user-agent'] || 'Unknown';

    const loginResult = this.streamerJwt.login(streamer, newSessionId);
    const newOwnerKey = this.streamerJwt.sessionOwnerKeyForStreamer(streamer);
    await this.sessionService.createSession(newSessionId, newOwnerKey, ip, userAgent);

    if (oldSessionId && oldSessionId !== newSessionId) {
      const oldOwnerKey =
        oldClaims?.actorRole === 'ASSISTANT' && oldClaims?.actorTwitchId
          ? `assistant:${oldClaims.sub}:${oldClaims.actorTwitchId}`
          : oldClaims?.sub || newOwnerKey;
      await this.sessionService.terminateSession(oldSessionId, oldOwnerKey);
    }

    return {
      streamer: loginResult.streamer,
      accessToken: loginResult.access_token,
      refreshToken: loginResult.refresh_token,
      atMaxAgeSec: this.streamerJwt.getAtMaxAgeSec(),
      rtMaxAgeSec: this.streamerJwt.getRtMaxAgeSec(),
    };
  }

  sessionIdFromCookieToken(token: string | undefined): string | undefined {
    return this.streamerJwt.decodeSessionClaims(token)?.jti;
  }

  async listActiveSessionsForClient(userId: string) {
    const sessions = await this.sessionService.getUserSessions(userId);
    return {
      sessions: sessions.map((s) => ({
        sessionId: s.sessionId,
        ip: s.fingerprint.ip,
        userAgent: s.fingerprint.userAgent,
        createdAt: s.fingerprint.createdAt,
        lastUsedAt: s.fingerprint.lastUsedAt,
        expiresAt: s.expiresAt,
      })),
    };
  }

  async terminateAllExceptCurrent(userId: string, exceptSessionId?: string) {
    const terminatedCount = await this.sessionService.terminateAllUserSessions(
      userId,
      exceptSessionId,
    );
    return {
      success: true as const,
      terminatedCount,
      message: `${terminatedCount} session(s) terminated`,
    };
  }

  async terminateUserSession(userId: string, sessionId: string): Promise<void> {
    await this.sessionService.terminateSession(sessionId, userId);
  }
}
