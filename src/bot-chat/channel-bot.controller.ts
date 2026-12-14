import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import type { Streamer } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequireAssistantPermission } from '../auth/decorators/require-assistant-permission.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { ChannelBotService } from './channel-bot.service.js';
import { WatchtimeService } from '../rules-engine/watchtime.service.js';

@Controller('channel-bot')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class ChannelBotController {
  constructor(
    private readonly channelBot: ChannelBotService,
    private readonly watchtime: WatchtimeService,
  ) {}

  @Get()
  async status(@CurrentUser() streamer: Streamer) {
    const [bot, watchtimeStatus] = await Promise.all([
      this.channelBot.status(streamer, true),
      this.watchtime.status(streamer.id),
    ]);
    return { ...bot, watchtimeStatus };
  }

  /** Считается ли watchtime на канале: ok / offline / noscope (нужно перезайти) / error */
  @Get('watchtime')
  async watchtimeStatus(@CurrentUser() streamer: Streamer) {
    return { status: await this.watchtime.status(streamer.id) };
  }

  @Get('viewer/:twitchUserId')
  viewer(@CurrentUser() streamer: Streamer, @Param('twitchUserId') twitchUserId: string) {
    return this.channelBot.viewerFacts(streamer.id, streamer.twitchChannelId, twitchUserId);
  }

  @Post('check')
  check(@CurrentUser() streamer: Streamer) {
    return this.channelBot.status(streamer, true);
  }

  @Patch()
  @RequireAssistantPermission('manageBot')
  async update(
    @CurrentUser() streamer: Streamer,
    @Body() body: { enabled?: boolean; watchtime?: boolean; streak?: boolean; commands?: boolean },
  ) {
    await this.channelBot.update(streamer.id, {
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      watchtime: typeof body.watchtime === 'boolean' ? body.watchtime : undefined,
      streak: typeof body.streak === 'boolean' ? body.streak : undefined,
      commands: typeof body.commands === 'boolean' ? body.commands : undefined,
    });
    return this.channelBot.status(streamer, true);
  }
}
