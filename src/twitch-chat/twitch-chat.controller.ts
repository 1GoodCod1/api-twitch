import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { StreamerGuard } from '../auth/guards/streamer.guard';
import { TwitchChatService, ChatMessageEvent } from './twitch-chat.service';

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
