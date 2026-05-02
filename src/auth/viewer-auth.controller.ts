import {
  Controller,
  Get,
  Post,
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
    if (!user?.id) {
      this.logger.error('Viewer callback: req.user missing id');
      return res.redirect(`${this.getFrontendUrl()}/?viewer_error=auth_failed`);
    }

    try {
      const streamerCookies = await this.viewerAuthService.tryPromoteToStreamerSessionIfEligible(
        user,
        {
          ip: getClientIp(req),
          userAgent: req.headers['user-agent'] || 'Unknown',
        },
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

  /** Отслеживаемые каналы (Helix); требуется user:read:follows и перелогин после добавления scope. */
  @Get('follows')
  @UseGuards(ViewerJwtAuthGuard)
  async getFollows(@Req() req: Request) {
    if (!req.user?.id) throw new UnauthorizedException();
    return this.viewerAuthService.getViewerFollowedChannels(req.user.id);
  }

  @Post('logout')
  async logout(@Res() res: Response) {
    this.viewerAuthService.clearViewerSessionCookie(res);
    return res.status(200).json({ success: true });
  }
}
