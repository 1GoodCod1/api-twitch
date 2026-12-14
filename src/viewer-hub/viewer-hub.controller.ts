import { Controller, Get, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { ViewerJwtAuthGuard } from '../auth/guards/viewer-jwt-auth.guard.js';
import { ViewerHubService } from './viewer-hub.service.js';

/** Кабинет зрителя: одна сводка на страницу */
@Controller('auth/viewer')
export class ViewerHubController {
  constructor(private readonly hub: ViewerHubService) {}

  @Get('stats')
  @UseGuards(ViewerJwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  stats(@Req() req: Request) {
    const u = req.user as { twitchUserId?: string } | undefined;
    if (!u?.twitchUserId) throw new UnauthorizedException();
    return this.hub.stats(u.twitchUserId);
  }

  @Get('watching')
  @UseGuards(ViewerJwtAuthGuard)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  watching(@Req() req: Request) {
    const u = req.user as { twitchUserId?: string } | undefined;
    if (!u?.twitchUserId) throw new UnauthorizedException();
    return this.hub.watching(u.twitchUserId);
  }

  @Get('overview')
  @UseGuards(ViewerJwtAuthGuard)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  overview(@Req() req: Request) {
    const u = req.user as { id?: string; twitchUserId?: string } | undefined;
    if (!u?.id || !u.twitchUserId) throw new UnauthorizedException();
    return this.hub.overview(u.id, u.twitchUserId);
  }
}
