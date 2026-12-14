import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { ViewerAuthService } from '../auth/viewer-auth.service.js';
import { ViewerJwtAuthGuard } from '../auth/guards/viewer-jwt-auth.guard.js';
import { getClientIp } from '../auth/utils/auth-http.util.js';
import { SkinDropsService, type ViewerIdentity } from './skin-drops.service.js';

/** Страница раздачи по ссылке: открыта всем, вход — только через Twitch. */
@Controller('public/skin-drops')
export class SkinDropsPublicController {
  constructor(
    private readonly drops: SkinDropsService,
    private readonly viewerAuth: ViewerAuthService,
  ) {}

  /** Зритель, если он вошёл; иначе null (страница открыта и без входа) */
  private async viewerFrom(req: Request): Promise<ViewerIdentity | null> {
    const token = this.viewerAuth.extractTokenFromCookie(req);
    if (!token) return null;
    try {
      const payload = this.viewerAuth.verifySessionToken(token);
      const profile = await this.viewerAuth.getViewerProfile(payload.sub);
      return {
        id: profile.id,
        twitchUserId: profile.twitchUserId,
        twitchUsername: profile.twitchUsername,
        twitchAvatar: profile.twitchAvatar ?? null,
      };
    } catch {
      return null;
    }
  }

  @Get('live')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  live() {
    return this.drops.liveDrops();
  }

  @Get('channel/:login')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  channel(@Param('login') login: string) {
    return this.drops.channelDrops(login.slice(0, 40));
  }

  @Get(':slug')
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  state(@Param('slug') slug: string) {
    return this.drops.publicState(slug.slice(0, 20));
  }

  @Get(':slug/entries')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  entries(@Param('slug') slug: string, @Query('q') q?: string, @Query('offset') offset?: string) {
    return this.drops.publicEntries(
      slug.slice(0, 20),
      (q ?? '').trim().slice(0, 40),
      Number(offset) || 0,
    );
  }

  @Get(':slug/me')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  async me(@Param('slug') slug: string, @Req() req: Request) {
    return this.drops.viewerState(slug.slice(0, 20), await this.viewerFrom(req));
  }

  @Post(':slug/join')
  @UseGuards(ViewerJwtAuthGuard)
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  join(@Param('slug') slug: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    const u = req.user as unknown as {
      id: string;
      twitchUserId: string;
      twitchUsername: string;
      twitchAvatar: string | null;
    };
    return this.drops.join(
      slug.slice(0, 20),
      {
        id: u.id,
        twitchUserId: u.twitchUserId,
        twitchUsername: u.twitchUsername,
        twitchAvatar: u.twitchAvatar ?? null,
      },
      body ?? {},
      getClientIp(req),
    );
  }
}
