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
  Param,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthGuard } from '@nestjs/passport';
import { AuthService } from './auth.service.js';
import { AuthSessionFlowService } from './auth-session-flow.service.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { SessionGuard } from './guards/session.guard.js';
import { RefreshTokenGuard } from './guards/refresh-token.guard.js';
import { CurrentUser } from './decorators/current-user.decorator.js';
import { OAuthExceptionFilter } from './filters/oauth-exception.filter.js';
import { STREAMER_SESSION_COOKIE } from './constants.js';
import { getClientIp } from './utils/auth-http.util.js';
import type { Streamer } from '@prisma/client';

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private authService: AuthService,
    private authSessionFlow: AuthSessionFlowService,
  ) {}

  @Get('twitch-admin')
  async twitchAdminInit(@Res() res: Response) {
    // Ставим cookie и потом сами редиректим на /auth/twitch (где Passport guard сработает)
    res.cookie('oauth_origin', 'admin', {
      httpOnly: true,
      secure: this.authSessionFlow.isProduction(),
      sameSite: 'lax',
      maxAge: 5 * 60 * 1000,
      path: '/',
    });
    return res.redirect('/auth/twitch');
  }

  @Get('twitch')
  @UseGuards(AuthGuard('twitch'))
  async twitchAuth() {
    // Passport redirects to Twitch
  }

  @Get('twitch/callback')
  @UseGuards(AuthGuard('twitch'))
  @UseFilters(OAuthExceptionFilter)
  async twitchCallback(@Req() req: Request, @Res() res: Response) {
    const streamer = req.user as Streamer | undefined;
    if (!streamer?.id) {
      this.logger.error(
        `Twitch callback: req.user has no id (keys=${streamer && typeof streamer === 'object' ? Object.keys(streamer as object).join(',') : 'n/a'})`,
      );
      return res.redirect(
        `${this.authSessionFlow.getFrontendBaseUrl()}/streamer/login?error=auth_failed`,
      );
    }
    try {
      const { accessToken, refreshToken, atMaxAgeSec, rtMaxAgeSec } =
        await this.authSessionFlow.establishSessionAfterOAuth(streamer, {
          ip: getClientIp(req),
          userAgent: req.headers['user-agent'] || 'Unknown',
        });
      this.authSessionFlow.applyStreamerSessionCookie(res, accessToken, atMaxAgeSec);
      this.authSessionFlow.applyRefreshCookie(res, refreshToken, rtMaxAgeSec);
      const origin = req.cookies?.['oauth_origin'];
      res.clearCookie('oauth_origin', { path: '/' });
      if (origin === 'admin') {
        const adminUrl = this.authSessionFlow.getAdminBaseUrl();
        return res.redirect(`${adminUrl}/`);
      }
      return res.redirect(`${this.authSessionFlow.getFrontendBaseUrl()}/auth/callback`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Twitch callback failed: ${msg}`);
      return res.redirect(this.authSessionFlow.buildOAuthErrorRedirect(msg));
    }
  }

  @Post('logout')
  async logout(@Req() req: Request, @Res() res: Response) {
    await this.authSessionFlow.logoutAndClearCookie(req, res);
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
  @UseGuards(RefreshTokenGuard)
  async refreshToken(@Req() req: Request, @Res() res: Response) {
    if (!req.user) {
      throw new UnauthorizedException();
    }
    const streamer = req.user as Streamer;
    const { streamer: payload, accessToken, refreshToken, atMaxAgeSec, rtMaxAgeSec } =
      await this.authSessionFlow.rotateSession(req, streamer);
    this.authSessionFlow.applyStreamerSessionCookie(res, accessToken, atMaxAgeSec);
    this.authSessionFlow.applyRefreshCookie(res, refreshToken, rtMaxAgeSec);
    return res.status(200).json({ streamer: payload });
  }

  @Get('sessions')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async getActiveSessions(@CurrentUser() user: Streamer) {
    return this.authSessionFlow.listActiveSessionsForClient(user.id);
  }

  @Delete('sessions/all')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async terminateAllSessions(
    @CurrentUser() user: Streamer,
    @Req() req: Request,
    @Body() body: { exceptCurrent?: boolean },
  ) {
    let currentSessionId: string | undefined;
    if (body.exceptCurrent !== false) {
      currentSessionId = this.authSessionFlow.sessionIdFromCookieToken(
        req.cookies?.[STREAMER_SESSION_COOKIE],
      );
    }
    return this.authSessionFlow.terminateAllExceptCurrent(user.id, currentSessionId);
  }

  @Delete('sessions/:sessionId')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async terminateSession(
    @CurrentUser() user: Streamer,
    @Param('sessionId') sessionId: string,
  ) {
    await this.authSessionFlow.terminateUserSession(user.id, sessionId);
    return {
      success: true,
      message: 'Session terminated',
    };
  }
}
