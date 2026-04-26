import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { Streamer } from '@prisma/client';
import { SessionService } from './services/session.service.js';
import { StreamerJwtAuthService } from './streamer-jwt-auth.service.js';
import { STREAMER_SESSION_COOKIE, parseJwtExpiresToSeconds } from './constants.js';
import { getClientIp } from './utils/auth-http.util.js';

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

  buildOAuthErrorRedirect(detail?: string): string {
    const base = this.getFrontendBaseUrl();
    let url = `${base}/streamer/login?error=auth_failed`;
    if (!this.isProduction() && detail) {
      url += `&detail=${encodeURIComponent(detail.slice(0, 400))}`;
    }
    return url;
  }

  async establishSessionAfterOAuth(
    streamer: Streamer,
    ctx: { ip: string; userAgent: string },
  ): Promise<{ accessToken: string; sessionMaxAgeSec: number }> {
    const sessionId = randomUUID();
    const loginResult = await this.streamerJwt.login(streamer, sessionId);
    await this.sessionService.createSession(sessionId, streamer.id, ctx.ip, ctx.userAgent);
    const sessionMaxAgeSec = parseJwtExpiresToSeconds(
      this.configService.get<string>('JWT_EXPIRES_IN'),
    );
    return { accessToken: loginResult.access_token, sessionMaxAgeSec };
  }

  applyStreamerSessionCookie(
    res: Response,
    accessToken: string,
    sessionMaxAgeSec: number,
  ): void {
    const isProduction = this.isProduction();
    res.cookie(STREAMER_SESSION_COOKIE, accessToken, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'strict' : 'lax',
      path: '/',
      maxAge: sessionMaxAgeSec * 1000,
    });
  }

  async logoutAndClearCookie(req: Request, res: Response): Promise<void> {
    try {
      const token = req.cookies?.[STREAMER_SESSION_COOKIE];
      if (token) {
        const claims = this.streamerJwt.decodeSessionClaims(token);
        if (claims) {
          await this.sessionService.terminateSession(claims.jti, claims.sub);
        }
      }
    } catch {
      // игнорируем, cookie всё равно очистим
    }
    res.clearCookie(STREAMER_SESSION_COOKIE, { path: '/' });
  }

  async rotateSession(req: Request, streamer: Streamer): Promise<{
    streamer: Awaited<ReturnType<StreamerJwtAuthService['login']>>['streamer'];
    accessToken: string;
    sessionMaxAgeSec: number;
  }> {
    const oldToken = req.cookies?.[STREAMER_SESSION_COOKIE];
    const oldClaims = this.streamerJwt.decodeSessionClaims(oldToken);
    const oldSessionId = oldClaims?.jti;

    const newSessionId = randomUUID();
    const ip = getClientIp(req);
    const userAgent = req.headers['user-agent'] || 'Unknown';

    const loginResult = await this.streamerJwt.login(streamer, newSessionId);
    await this.sessionService.createSession(newSessionId, streamer.id, ip, userAgent);

    if (oldSessionId && oldSessionId !== newSessionId) {
      await this.sessionService.terminateSession(oldSessionId, streamer.id);
    }

    const sessionMaxAgeSec = parseJwtExpiresToSeconds(
      this.configService.get<string>('JWT_EXPIRES_IN'),
    );
    return {
      streamer: loginResult.streamer,
      accessToken: loginResult.access_token,
      sessionMaxAgeSec,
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
