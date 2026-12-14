import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { Streamer } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequireAssistantPermission } from '../auth/decorators/require-assistant-permission.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { StreamersService } from '../streamers/streamers.service.js';
import { DepositsService } from './deposits.service.js';
import { CreateDepositDto, PatchDepositDto } from './dto/deposit.dto.js';

@Controller('deposits')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class DepositsController {
  constructor(
    private deposits: DepositsService,
    private streamersService: StreamersService,
  ) {}

  @Get()
  async list(@CurrentUser() streamer: Streamer) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.deposits.list(streamer.id);
  }

  /** История выводов зрителя (карточка победителя) */
  @Get('viewer/:twitchUserId')
  async byViewer(
    @CurrentUser() streamer: Streamer,
    @Param('twitchUserId') twitchUserId: string,
    @Query('nick') nick?: string,
  ) {
    if (!/^[A-Za-z0-9_]{1,40}$/.test(twitchUserId)) throw new BadRequestException('Invalid user');
    const cleanNick = nick && /^[A-Za-z0-9_]{1,25}$/.test(nick) ? nick : undefined;
    await this.streamersService.ensureStreamer(streamer.id);
    return this.deposits.byViewer(streamer.id, twitchUserId, cleanNick);
  }

  @Get('winner/:winnerId')
  async byWinner(
    @CurrentUser() streamer: Streamer,
    @Param('winnerId', ParseUUIDPipe) winnerId: string,
  ) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.deposits.byWinner(streamer.id, winnerId);
  }

  @Post()
  @RequireAssistantPermission('manageDeposits')
  async create(@CurrentUser() streamer: Streamer, @Body() dto: CreateDepositDto) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.deposits.create(streamer.id, dto);
  }

  @Patch(':id')
  @RequireAssistantPermission('manageDeposits')
  async patch(
    @CurrentUser() streamer: Streamer,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PatchDepositDto,
  ) {
    return this.deposits.patch(streamer.id, id, dto);
  }

  @Delete(':id')
  @RequireAssistantPermission('manageDeposits')
  async remove(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    await this.deposits.remove(streamer.id, id);
    return { ok: true };
  }
}
