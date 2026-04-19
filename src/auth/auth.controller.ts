import {
  Controller,
  Get,
  Req,
  Res,
  UseGuards,
  UseFilters,
  Post,
  Delete,
  Body,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { AuthGuard } from '@nestjs/passport';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { SessionGuard } from './guards/session.guard';
import { CurrentUser } from './decorators/current-user.decorator';
import { SessionService } from './services/session.service';
import { TwitchService } from '../twitch/twitch.service';
import { ConfigService } from '@nestjs/config';
import { OAuthExceptionFilter } from './filters/oauth-exception.filter';
import { STREAMER_SESSION_COOKIE, parseJwtExpiresToSeconds } from './constants';
import type { Streamer } from '@prisma/client';

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private authService: AuthService,
    private twitchService: TwitchService,
    private configService: ConfigService,
    private sessionService: SessionService,
  ) {}

  @Get('twitch')
  @UseGuards(AuthGuard('twitch'))
  async twitchAuth() {
    // Passport redirects to Twitch
  }

  @Get('twitch/callback')
  @UseGuards(AuthGuard('twitch'))
  @UseFilters(OAuthExceptionFilter)
  async twitchCallback(@Req() req: Request, @Res() res: Response) {
    const frontendUrl = this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001';
    const streamer = req.user as Streamer | undefined;
    if (!streamer?.id) {
      this.logger.error(
        `Twitch callback: req.user has no id (keys=${streamer && typeof streamer === 'object' ? Object.keys(streamer as object).join(',') : 'n/a'})`,
      );
      return res.redirect(`${frontendUrl}/streamer/login?error=auth_failed`);
    }
    const isProduction = this.configService.get<boolean>('app.isProd') ?? false;
    try {
      // Генерируем sessionId и создаём fingerprint
      const sessionId = randomUUID();
      const ip = this.getClientIp(req);
      const userAgent = req.headers['user-agent'] || 'Unknown';

      // Создаём JWT с sessionId
      const loginResult = await this.authService.login(streamer, sessionId);

      // Сохраняем сессию в Redis с fingerprint
      await this.sessionService.createSession(
        sessionId,
        streamer.id,
        ip,
        userAgent,
      );

      // Длительность сессии = JWT_EXPIRES_IN (единый источник для cookie и Redis)
      const sessionMaxAgeSec = parseJwtExpiresToSeconds(this.configService.get<string>('JWT_EXPIRES_IN'));
      res.cookie(STREAMER_SESSION_COOKIE, loginResult.access_token, {
        httpOnly: true,
        secure: isProduction,
        sameSite: isProduction ? 'strict' : 'lax',
        path: '/',
        maxAge: sessionMaxAgeSec * 1000,
      });
      
      return res.redirect(`${frontendUrl}/auth/callback`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Twitch callback failed: ${msg}`);
      const isProd = this.configService.get<boolean>('app.isProd') ?? false;
      let url = `${frontendUrl}/streamer/login?error=auth_failed`;
      if (!isProd && msg) {
        url += `&detail=${encodeURIComponent(msg.slice(0, 400))}`;
      }
      return res.redirect(url);
    }
  }

  private getClientIp(req: Request): string {
    return (
      req.headers['x-forwarded-for']?.toString().split(',')[0] ||
      req.headers['x-real-ip']?.toString() ||
      req.socket?.remoteAddress ||
      'unknown'
    );
  }

  @Post('logout')
  async logout(@Req() req: Request, @Res() res: Response) {
    try {
      // Извлекаем sessionId из JWT
      const token = req.cookies?.[STREAMER_SESSION_COOKIE];
      if (token) {
        const claims = this.authService.decodeSessionClaims(token);
        if (claims) {
          await this.sessionService.terminateSession(claims.jti, claims.sub);
        }
      }
    } catch (err) {
      // Игнорируем ошибки, всё равно очищаем cookie
    }
    
    res.clearCookie(STREAMER_SESSION_COOKIE, { path: '/' });
    return res.status(200).json({ success: true });
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  async getProfile(@Req() req: Request) {
    if (!req.user) {
      throw new UnauthorizedException();
    }
    return this.authService.getProfileForClient(req.user);
  }

  @Post('refresh')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async refreshToken(@Req() req: Request, @Res() res: Response) {
    const isProduction = this.configService.get<boolean>('app.isProd') ?? false;

    if (!req.user) {
      throw new UnauthorizedException();
    }

    // Rotation: выпускаем НОВЫЙ sessionId, завершаем старую Redis-сессию,
    // создаём новую с тем же fingerprint. Украденный старый JWT становится невалидным
    // на следующем refresh, т.к. SessionGuard ищет сессию по jti в Redis.
    const oldToken = req.cookies?.[STREAMER_SESSION_COOKIE];
    const oldClaims = this.authService.decodeSessionClaims(oldToken);
    const oldSessionId = oldClaims?.jti;

    const newSessionId = randomUUID();
    const ip = this.getClientIp(req);
    const userAgent = req.headers['user-agent'] || 'Unknown';

    const loginResult = await this.authService.login(req.user, newSessionId);
    await this.sessionService.createSession(newSessionId, (req.user as Streamer).id, ip, userAgent);

    if (oldSessionId && oldSessionId !== newSessionId) {
      await this.sessionService.terminateSession(oldSessionId, (req.user as Streamer).id);
    }

    const sessionMaxAgeSec = parseJwtExpiresToSeconds(this.configService.get<string>('JWT_EXPIRES_IN'));
    res.cookie(STREAMER_SESSION_COOKIE, loginResult.access_token, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'strict' : 'lax',
      path: '/',
      maxAge: sessionMaxAgeSec * 1000,
    });

    // Возвращаем только данные стримера (БЕЗ токена в теле)
    return res.status(200).json({ streamer: loginResult.streamer });
  }

  @Get('sessions')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async getActiveSessions(@CurrentUser() user: Streamer) {
    const sessions = await this.sessionService.getUserSessions(user.id);
    return {
      sessions: sessions.map(s => ({
        sessionId: s.sessionId,
        ip: s.fingerprint.ip,
        userAgent: s.fingerprint.userAgent,
        createdAt: s.fingerprint.createdAt,
        lastUsedAt: s.fingerprint.lastUsedAt,
        expiresAt: s.expiresAt,
      })),
    };
  }

  @Delete('sessions/all')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async terminateAllSessions(
    @CurrentUser() user: Streamer,
    @Req() req: Request,
    @Body() body: { exceptCurrent?: boolean },
  ) {
    // Получаем текущий sessionId если нужно сохранить его
    let currentSessionId: string | undefined;
    if (body.exceptCurrent !== false) {
      const token = req.cookies?.[STREAMER_SESSION_COOKIE];
      currentSessionId = this.authService.decodeSessionClaims(token)?.jti;
    }

    const terminatedCount = await this.sessionService.terminateAllUserSessions(
      user.id,
      currentSessionId,
    );

    return {
      success: true,
      terminatedCount,
      message: `${terminatedCount} session(s) terminated`,
    };
  }

  @Delete('sessions/:sessionId')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async terminateSession(
    @CurrentUser() user: Streamer,
    @Req() req: Request,
  ) {
    const sessionId = Array.isArray(req.params.sessionId) ? req.params.sessionId[0] : req.params.sessionId;
    await this.sessionService.terminateSession(sessionId, user.id);
    return {
      success: true,
      message: 'Session terminated',
    };
  }
}
