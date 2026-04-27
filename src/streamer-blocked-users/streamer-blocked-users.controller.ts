import { Body, Controller, Delete, Get, Param, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { Streamer } from '@prisma/client';
import { StreamerBlockedUsersService } from './streamer-blocked-users.service.js';
import { BlockUserDto } from './dto/block-user.dto.js';

@Controller('streamer-blocks')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class StreamerBlockedUsersController {
  constructor(private readonly service: StreamerBlockedUsersService) {}

  @Get()
  async list(@CurrentUser() streamer: Streamer) {
    return this.service.list(streamer.id);
  }

  @Post()
  async block(@CurrentUser() streamer: Streamer, @Body() dto: BlockUserDto) {
    await this.service.block(streamer.id, dto.twitchUserId, dto.twitchUsername, dto.reason);
    return { success: true };
  }

  @Delete(':twitchUserId')
  async unblock(@CurrentUser() streamer: Streamer, @Param('twitchUserId') twitchUserId: string) {
    await this.service.unblock(streamer.id, twitchUserId);
    return { success: true };
  }
}
