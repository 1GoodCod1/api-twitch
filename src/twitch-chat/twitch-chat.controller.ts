import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { TwitchChatService } from './twitch-chat.service.js';
import type { ChatMessageEvent } from './twitch-chat.service.js';

@Controller('twitch-chat')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class TwitchChatController {
  constructor(private twitchChatService: TwitchChatService) {}

  @Post('message')
  async handleMessage(@Body() event: ChatMessageEvent) {
    await this.twitchChatService.handleChatMessage(event);
    return { success: true };
  }
}
