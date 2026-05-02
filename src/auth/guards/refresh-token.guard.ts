import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import type { Request } from 'express';
import { StreamerJwtAuthService } from '../streamer-jwt-auth.service.js';
import { SessionService } from '../services/session.service.js';
import { StreamersService } from '../../streamers/streamers.service.js';
import { STREAMER_REFRESH_COOKIE } from '../constants.js';

@Injectable()
export class RefreshTokenGuard implements CanActivate {
  private readonly logger = new Logger(RefreshTokenGuard.name);

  constructor(
    private streamerJwt: StreamerJwtAuthService,
    private sessionService: SessionService,
    private streamersService: StreamersService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const token = req.cookies?.[STREAMER_REFRESH_COOKIE];

    if (!token) {
      throw new UnauthorizedException('Refresh token missing');
    }

    let payload;
    try {
      payload = this.streamerJwt.verifyRefreshToken(token);
    } catch (err) {
      this.logger.warn(`Invalid refresh token: ${err instanceof Error ? err.message : err}`);
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const sessionResult = await this.sessionService.validateSession(
      payload.jti,
      req.ip || 'unknown',
      req.headers['user-agent'] || 'Unknown',
    );

    if (!sessionResult.valid) {
      this.logger.warn(`Refresh token session invalid: jti=${payload.jti}, reason=${sessionResult.reason}`);
      throw new UnauthorizedException('Session not found or expired');
    }

    const streamer = await this.streamersService.findById(payload.sub);
    if (!streamer) {
      throw new UnauthorizedException();
    }

    await this.streamerJwt.assertEligibleForStreamerSession(streamer);

    req.user = streamer;
    return true;
  }
}
