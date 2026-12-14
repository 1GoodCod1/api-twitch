import {
  Controller,
  ForbiddenException,
  Get,
  Post,
  Put,
  Body,
  Req,
  Res,
  UseGuards,
  UseFilters,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthGuard } from '@nestjs/passport';
import { ViewerAuthService } from './viewer-auth.service.js';
import { ViewerJwtAuthGuard } from './guards/viewer-jwt-auth.guard.js';
import { OAuthExceptionFilter } from './filters/oauth-exception.filter.js';
import { ConfigService } from '@nestjs/config';
import { AuthSessionFlowService } from './auth-session-flow.service.js';
import { getClientIp } from './utils/auth-http.util.js';
import type { User } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';

@Controller('auth/viewer')
export class ViewerAuthController {
  private readonly logger = new Logger(ViewerAuthController.name);

  constructor(
    private viewerAuthService: ViewerAuthService,
    private configService: ConfigService,
    private authSessionFlow: AuthSessionFlowService,
  ) {}

  private getFrontendUrl(): string {
    return this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001';
  }

  private isProd(): boolean {
    return this.configService.get<boolean>('app.isProd') ?? false;
  }

  @Get('twitch')
  @UseGuards(AuthGuard('twitch-viewer'))
  async twitchAuth() {
    // Passport redirects to Twitch
  }

  @Get('twitch/callback')
  @UseGuards(AuthGuard('twitch-viewer'))
  @UseFilters(OAuthExceptionFilter)
  async twitchCallback(@Req() req: Request, @Res() res: Response) {
    const user = req.user as User | undefined;
    const origin = req.cookies?.['oauth_origin'];
    if (origin) {
      res.clearCookie('oauth_origin', { path: '/' });
    }

    if (!user?.id) {
      this.logger.error('Viewer callback: req.user missing id');
      return res.redirect(`${this.getFrontendUrl()}/?viewer_error=auth_failed`);
    }

    const ctx = {
      ip: getClientIp(req),
      userAgent: req.headers['user-agent'] || 'Unknown',
    };

    try {
      // Если пользователь явно нажал «Войти как ассистент»
      if (origin === 'assistant') {
        const assistantCookies = await this.viewerAuthService.tryEstablishAssistantSessionForViewer(
          user,
          ctx,
        );
        if (!assistantCookies) {
          return res.redirect(
            this.authSessionFlow.buildOAuthErrorRedirect(
              `Ваш Twitch ID (${user.twitchUserId}, @${user.twitchUsername}) не закреплён как ассистент ни у одного стримера.`,
              'assistant_not_bound',
            ),
          );
        }
        this.viewerAuthService.clearViewerSessionCookie(res);
        this.authSessionFlow.applyStreamerSessionCookie(
          res,
          assistantCookies.accessToken,
          assistantCookies.atMaxAgeSec,
        );
        this.authSessionFlow.applyRefreshCookie(
          res,
          assistantCookies.refreshToken,
          assistantCookies.rtMaxAgeSec,
        );
        return res.redirect(`${this.authSessionFlow.getFrontendBaseUrl()}/auth/callback`);
      }

      const streamerCookies = await this.viewerAuthService.tryPromoteToStreamerSessionIfEligible(
        user,
        ctx,
      );
      if (streamerCookies) {
        this.viewerAuthService.clearViewerSessionCookie(res);
        this.authSessionFlow.applyStreamerSessionCookie(
          res,
          streamerCookies.accessToken,
          streamerCookies.atMaxAgeSec,
        );
        this.authSessionFlow.applyRefreshCookie(
          res,
          streamerCookies.refreshToken,
          streamerCookies.rtMaxAgeSec,
        );
        return res.redirect(`${this.authSessionFlow.getFrontendBaseUrl()}/auth/callback`);
      }

      const token = this.viewerAuthService.issueSessionToken(user);
      this.viewerAuthService.applyViewerSessionCookie(res, token, this.isProd());
      return res.redirect(`${this.getFrontendUrl()}/viewer/callback`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Viewer callback failed: ${msg}`);
      return res.redirect(`${this.getFrontendUrl()}/?viewer_error=auth_failed`);
    }
  }

  @Get('me')
  @UseGuards(ViewerJwtAuthGuard)
  async getMe(@Req() req: Request) {
    if (!req.user) throw new UnauthorizedException();
    return req.user;
  }

  /** Ссылка на обмен Steam — для получения скинов из раздач */
  @Put('trade-url')
  @UseGuards(ViewerJwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async setTradeUrl(@Req() req: Request, @Body() body: Record<string, unknown>) {
    const user = req.user as { id?: string } | undefined;
    if (!user?.id) throw new UnauthorizedException();
    return this.viewerAuthService.setSteamTradeUrl(user.id, body?.url ?? null);
  }

  /** Быстрый переход уже залогиненного зрителя в кабинет стримера, если его Twitch ID закрепили ассистентом */
  @Post('enter-assistant')
  @UseGuards(ViewerJwtAuthGuard)
  async enterAssistant(@Req() req: Request, @Res() res: Response) {
    const viewer = req.user as
      | { twitchUserId?: string; twitchUsername?: string; twitchAvatar?: string | null }
      | undefined;
    if (!viewer?.twitchUserId || !viewer.twitchUsername) {
      throw new UnauthorizedException();
    }
    const cookies = await this.viewerAuthService.tryEstablishAssistantSessionForViewer(
      {
        twitchUserId: viewer.twitchUserId,
        twitchUsername: viewer.twitchUsername,
        twitchAvatar: viewer.twitchAvatar ?? null,
      },
      {
        ip: getClientIp(req),
        userAgent: req.headers['user-agent'] || 'Unknown',
      },
    );
    if (!cookies) {
      throw new ForbiddenException(
        'Ваш Twitch ID ещё не закреплён как ассистент ни на одном канале',
      );
    }
    this.viewerAuthService.clearViewerSessionCookie(res);
    this.authSessionFlow.applyStreamerSessionCookie(res, cookies.accessToken, cookies.atMaxAgeSec);
    this.authSessionFlow.applyRefreshCookie(res, cookies.refreshToken, cookies.rtMaxAgeSec);
    return res.status(200).json({ ok: true });
  }

  @Post('logout')
  async logout(@Res() res: Response) {
    this.viewerAuthService.clearViewerSessionCookie(res);
    return res.status(200).json({ success: true });
  }
}
