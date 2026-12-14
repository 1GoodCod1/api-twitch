import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { AuthService } from '../auth.service.js';
import { SessionService } from '../services/session.service.js';
import { STREAMER_SESSION_COOKIE } from '../constants.js';
import type { StreamerAccessJwtPayload } from '../types/streamer-access-jwt.types.js';

function jwtFromCookieOrHeader(req: Request): string | null {
  const cookie = req?.cookies?.[STREAMER_SESSION_COOKIE];
  if (cookie) return cookie;
  return ExtractJwt.fromAuthHeaderAsBearerToken()(req);
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private configService: ConfigService,
    private authService: AuthService,
    private sessionService: SessionService,
  ) {
    super({
      jwtFromRequest: jwtFromCookieOrHeader,
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_SECRET'),
      algorithms: ['HS256'],
    });
  }

  async validate(payload: StreamerAccessJwtPayload) {
    // Подпись верна — но сессия должна быть жива: после выхода (или смены воркспейса) токен больше не пускает,
    // даже если cookie осталась в браузере
    if (!payload.jti || !(await this.sessionService.isActive(payload.jti))) {
      throw new UnauthorizedException('Session ended');
    }
    const user = await this.authService.validateJwtPayload(payload);
    if (!user) {
      throw new UnauthorizedException();
    }
    return user;
  }
}
