import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';

import { JwtService } from '@nestjs/jwt';

import type { Request } from 'express';

import { SessionService } from '../services/session.service.js';

import { STREAMER_SESSION_COOKIE } from '../constants.js';

import type { StreamerAccessJwtPayload } from '../types/streamer-access-jwt.types.js';

@Injectable()
export class SessionGuard implements CanActivate {
  private readonly logger = new Logger(SessionGuard.name);

  constructor(
    private jwtService: JwtService,

    private sessionService: SessionService,

    private configService: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();

    const response = context.switchToHttp().getResponse();

    // Извлекаем JWT из cookie

    const token = request.cookies?.[STREAMER_SESSION_COOKIE];

    if (!token) {
      throw new UnauthorizedException('No session token found');
    }

    // Валидируем JWT

    let payload: StreamerAccessJwtPayload;

    try {
      payload = this.jwtService.verify<StreamerAccessJwtPayload>(token);
    } catch {
      throw new UnauthorizedException('Invalid session token');
    }

    // Извлекаем sessionId из JWT (jti claim)

    const sessionId = payload.jti;

    if (!sessionId) {
      throw new UnauthorizedException('Invalid session: no session ID');
    }

    const fingerprintEnabled = this.isSessionFingerprintValidationEnabled();

    if (!fingerprintEnabled) {
      this.logger.warn(
        'Session fingerprint validation is off (SESSION_FINGERPRINT_VALIDATION=false). Use only for local debugging; keep enabled in production.',
      );

      return true;
    }

    // Получаем текущий IP и User-Agent

    const currentIp = this.getClientIp(request);

    const currentUserAgent = request.headers['user-agent'] || 'Unknown';

    // Проверяем fingerprint сессии

    const validation = await this.sessionService.validateSession(
      sessionId,

      currentIp,

      currentUserAgent,
    );

    if (!validation.valid) {
      // Логируем подозрительную активность

      await this.sessionService.logSuspiciousActivity(
        payload.sub,

        validation.reason || 'Unknown',

        {
          sessionId,

          expectedIp: validation.session?.fingerprint.ip,

          currentIp,

          expectedUserAgent: validation.session?.fingerprint.userAgent,

          currentUserAgent,
        },
      );

      const ownerKey =
        payload.actorRole === 'ASSISTANT' && payload.actorTwitchId
          ? `assistant:${payload.sub}:${payload.actorTwitchId}`
          : payload.sub;

      // Завершаем скомпрометированную сессию

      await this.sessionService.terminateSession(sessionId, ownerKey);

      // Очищаем cookie

      response.clearCookie(STREAMER_SESSION_COOKIE, { path: '/' });

      throw new UnauthorizedException(
        `Session terminated: ${validation.reason}. Please login again.`,
      );
    }

    // Сессия валидна, продолжаем

    return true;
  }

  private isSessionFingerprintValidationEnabled(): boolean {
    const raw = this.configService.get<string>(
      'SESSION_FINGERPRINT_VALIDATION',

      'true',
    );

    return raw !== 'false' && raw !== '0';
  }

  private getClientIp(request: Request): string {
    const xff = request.headers['x-forwarded-for'];
    const forwarded = Array.isArray(xff) ? xff[0] : xff?.split(',')[0]?.trim();
    const realIp = request.headers['x-real-ip'];
    const real = Array.isArray(realIp) ? realIp[0] : realIp;
    return forwarded || real || request.socket.remoteAddress || 'unknown';
  }
}
