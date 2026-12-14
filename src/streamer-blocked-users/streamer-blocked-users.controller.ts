import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequireAssistantPermission } from '../auth/decorators/require-assistant-permission.decorator.js';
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

  /** Общий чёрный список: настройки и кого отметили несколько каналов */
  @Get('network')
  async network(@CurrentUser() streamer: Streamer) {
    return this.service.networkSummary(streamer.id);
  }

  @Post('network')
  @RequireAssistantPermission('manageBlocklist')
  async setNetwork(
    @CurrentUser() streamer: Streamer,
    @Body() body: { share?: unknown; min?: unknown },
  ) {
    if (typeof body?.share !== 'boolean') throw new BadRequestException('share must be boolean');
    const min = Number(body.min ?? 0);
    await this.service.setNetworkConfig(streamer.id, body.share, Number.isFinite(min) ? min : 0);
    return this.service.networkSummary(streamer.id);
  }

  @Post()
  @RequireAssistantPermission('manageBlocklist')
  async block(@CurrentUser() streamer: Streamer, @Body() dto: BlockUserDto) {
    await this.service.block(streamer.id, dto.twitchUserId, dto.twitchUsername, dto.reason);
    return { success: true };
  }

  @Delete(':twitchUserId')
  @RequireAssistantPermission('manageBlocklist')
  async unblock(@CurrentUser() streamer: Streamer, @Param('twitchUserId') twitchUserId: string) {
    await this.service.unblock(streamer.id, twitchUserId);
    return { success: true };
  }
}
