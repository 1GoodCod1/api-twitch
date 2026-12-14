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
  BadRequestException,
  Logger,
  Param,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthGuard } from '@nestjs/passport';
import { AuthService } from './auth.service.js';
import { AuthSessionFlowService } from './auth-session-flow.service.js';
import { StreamerAssistantService } from './streamer-assistant.service.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { SessionGuard } from './guards/session.guard.js';
import { RefreshTokenGuard } from './guards/refresh-token.guard.js';
import { CurrentUser } from './decorators/current-user.decorator.js';
import { OAuthExceptionFilter } from './filters/oauth-exception.filter.js';
import { STREAMER_SESSION_COOKIE } from './constants.js';
import { getClientIp } from './utils/auth-http.util.js';
import type { StreamerWithSessionActor } from './types/streamer-access-jwt.types.js';

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private authService: AuthService,
    private authSessionFlow: AuthSessionFlowService,
    private assistantService: StreamerAssistantService,
  ) {}

  @Get('twitch-assistant')
  async twitchAssistantInit(@Res() res: Response) {
    res.cookie('oauth_origin', 'assistant', {
      httpOnly: true,
      secure: this.authSessionFlow.isProduction(),
      sameSite: 'lax',
      maxAge: 5 * 60 * 1000,
      path: '/',
    });
    return res.redirect('/auth/viewer/twitch');
  }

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
    const streamer = req.user as StreamerWithSessionActor | undefined;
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
    const streamer = req.user as StreamerWithSessionActor;
    const { accessToken, refreshToken, atMaxAgeSec, rtMaxAgeSec } =
      await this.authSessionFlow.rotateSession(req, streamer);
    this.authSessionFlow.applyStreamerSessionCookie(res, accessToken, atMaxAgeSec);
    this.authSessionFlow.applyRefreshCookie(res, refreshToken, rtMaxAgeSec);
    const fullProfile = await this.authService.getProfileForClient(streamer);
    return res.status(200).json({ streamer: fullProfile });
  }

  /** Переключение между своим каналом и каналом стримера, где пользователь закреплён ассистентом по Twitch ID */
  @Post('switch-workspace')
  @UseGuards(JwtAuthGuard)
  async switchWorkspace(
    @CurrentUser() user: StreamerWithSessionActor,
    @Body('streamerId') targetStreamerId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!targetStreamerId) {
      throw new BadRequestException('streamerId is required');
    }
    const actorTwitchId = user.__sessionActor?.isAssistant
      ? user.__sessionActor.twitchUserId
      : user.twitchChannelId;
    const target = await this.assistantService.resolveWorkspaceTarget(
      actorTwitchId,
      targetStreamerId,
    );
    const { accessToken, refreshToken, atMaxAgeSec, rtMaxAgeSec } =
      await this.authSessionFlow.rotateSession(req, target);
    this.authSessionFlow.applyStreamerSessionCookie(res, accessToken, atMaxAgeSec);
    this.authSessionFlow.applyRefreshCookie(res, refreshToken, rtMaxAgeSec);
    const fullProfile = await this.authService.getProfileForClient(target);
    return res.status(200).json({ streamer: fullProfile });
  }

  @Get('sessions')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async getActiveSessions(@CurrentUser() user: StreamerWithSessionActor) {
    const ownerKey = user.__sessionActor?.isAssistant
      ? this.assistantService.assistantSessionOwnerKey(user.id, user.__sessionActor.twitchUserId)
      : user.id;
    return this.authSessionFlow.listActiveSessionsForClient(ownerKey);
  }

  @Delete('sessions/all')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async terminateAllSessions(
    @CurrentUser() user: StreamerWithSessionActor,
    @Req() req: Request,
    @Body() body: { exceptCurrent?: boolean },
  ) {
    const ownerKey = user.__sessionActor?.isAssistant
      ? this.assistantService.assistantSessionOwnerKey(user.id, user.__sessionActor.twitchUserId)
      : user.id;
    let currentSessionId: string | undefined;
    if (body.exceptCurrent !== false) {
      currentSessionId = this.authSessionFlow.sessionIdFromCookieToken(
        req.cookies?.[STREAMER_SESSION_COOKIE],
      );
    }
    return this.authSessionFlow.terminateAllExceptCurrent(ownerKey, currentSessionId);
  }

  @Delete('sessions/:sessionId')
  @UseGuards(JwtAuthGuard, SessionGuard)
  async terminateSession(
    @CurrentUser() user: StreamerWithSessionActor,
    @Param('sessionId') sessionId: string,
  ) {
    const ownerKey = user.__sessionActor?.isAssistant
      ? this.assistantService.assistantSessionOwnerKey(user.id, user.__sessionActor.twitchUserId)
      : user.id;
    await this.authSessionFlow.terminateUserSession(ownerKey, sessionId);
    return {
      success: true,
      message: 'Session terminated',
    };
  }

  @Post('donationalerts/token')
  async exchangeDonationAlertsToken(
    @Body('code') code: string,
    @Body('redirect_uri') redirectUri: string,
  ) {
    if (!code) {
      throw new BadRequestException('Authorization code is required');
    }
    // Ключи только из окружения: секрет в коде попадает в сборку и репозиторий
    const clientId = (process.env.DONATIONALERTS_CLIENT_ID || '').trim();
    const clientSecret = (process.env.DONATIONALERTS_CLIENT_SECRET || '').trim();
    if (!clientId || !clientSecret) {
      this.logger.error(
        'DonationAlerts: не заданы DONATIONALERTS_CLIENT_ID / DONATIONALERTS_CLIENT_SECRET',
      );
      throw new ServiceUnavailableException('DonationAlerts не настроен на сервере');
    }
    this.logger.log(`Exchanging DA code with client_id=${clientId}, redirect_uri=${redirectUri}`);

    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code,
    });

    const response = await fetch('https://www.donationalerts.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const data = await response.json();
    if (!response.ok) {
      this.logger.error(`DonationAlerts token exchange failed: ${JSON.stringify(data)}`);
      throw new BadRequestException(
        data?.message || data?.error_description || 'DonationAlerts token exchange failed',
      );
    }

    let socketConnectionToken: string | undefined;
    let userId: number | undefined;
    let userName: string | undefined;

    if (data.access_token) {
      try {
        const userRes = await fetch('https://www.donationalerts.com/api/v1/user/oauth', {
          headers: { Authorization: `Bearer ${data.access_token}` },
        });
        if (userRes.ok) {
          const userJson = await userRes.json();
          socketConnectionToken = userJson?.data?.socket_connection_token;
          userId = userJson?.data?.id;
          userName = userJson?.data?.name;
        }
      } catch (err) {
        this.logger.warn(`Failed to fetch DA user profile: ${err}`);
      }
    }

    this.logger.log(`DonationAlerts token exchange successful! user=${userName}, id=${userId}`);
    return {
      ...data,
      socket_connection_token: socketConnectionToken,
      user_id: userId,
      user_name: userName,
    };
  }

  @Post('donationalerts/socket-token')
  async getDonationAlertsSocketToken(@Body('access_token') accessToken: string) {
    if (!accessToken) {
      throw new BadRequestException('access_token is required');
    }
    try {
      const userRes = await fetch('https://www.donationalerts.com/api/v1/user/oauth', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const userJson = await userRes.json();
      if (!userRes.ok) {
        throw new BadRequestException(
          userJson?.message || 'Failed to fetch DonationAlerts socket token',
        );
      }
      return {
        socket_connection_token: userJson?.data?.socket_connection_token,
        user_id: userJson?.data?.id,
        user_name: userJson?.data?.name,
      };
    } catch (err: any) {
      throw new BadRequestException(err?.message || 'DonationAlerts connection failed');
    }
  }

  @Post('donationalerts/subscribe-token')
  async getDonationAlertsSubscribeToken(
    @Body('access_token') accessToken: string,
    @Body('channels') channels: string[],
    @Body('client') client: string,
  ) {
    if (!accessToken || !channels?.length || !client) {
      throw new BadRequestException('access_token, channels and client are required');
    }
    try {
      const subRes = await fetch('https://www.donationalerts.com/api/v1/centrifuge/subscribe', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ channels, client }),
      });
      const subJson = await subRes.json();
      if (!subRes.ok) {
        throw new BadRequestException(subJson?.message || 'Failed to fetch subscription token');
      }
      return subJson;
    } catch (err: any) {
      throw new BadRequestException(err?.message || 'DonationAlerts subscription failed');
    }
  }
}
