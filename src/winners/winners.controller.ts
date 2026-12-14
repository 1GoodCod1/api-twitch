import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  UseGuards,
  ParseUUIDPipe,
  Query,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequireAssistantPermission } from '../auth/decorators/require-assistant-permission.decorator.js';
import { WinnersService } from './winners.service.js';
import { StreamersService } from '../streamers/streamers.service.js';
import type { Streamer } from '@prisma/client';
import { SelectWinnerUseCase } from '../giveaway-winners/select-winner.use-case.js';
import { RerollWinnerDto } from './dto/reroll-winner.dto.js';

@Controller('winners')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class WinnersController {
  constructor(
    private winnersService: WinnersService,
    private streamersService: StreamersService,
    private selectWinnerUseCase: SelectWinnerUseCase,
  ) {}

  @Get()
  async findAll(@CurrentUser() streamer: Streamer) {
    return this.winnersService.findAll(streamer.id);
  }

  @Get('history/:userId')
  async getWinnerHistory(
    @CurrentUser() streamer: Streamer,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.winnersService.getWinnerHistory(userId, streamer.id);
  }

  @Get('giveaway/:giveawayId')
  async findByGiveaway(
    @CurrentUser() streamer: Streamer,
    @Param('giveawayId', ParseUUIDPipe) giveawayId: string,
  ) {
    return this.winnersService.findByGiveaway(giveawayId, streamer.id);
  }

  @Get(':id/messages')
  async getWinnerMessages(
    @CurrentUser() streamer: Streamer,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('limit') limit?: string,
  ) {
    const take = limit ? Math.min(300, Math.max(1, parseInt(limit, 10) || 50)) : 50;
    return this.winnersService.getWinnerRecentMessages(id, take, streamer.id);
  }

  @Get(':id')
  async findOne(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    return this.winnersService.findOne(id, streamer.id);
  }

  @Post(':id/reroll')
  @RequireAssistantPermission('manageGiveaways')
  async reroll(
    @CurrentUser() streamer: Streamer,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RerollWinnerDto,
    /** ?pick=0 — только снять победителя: нового стример выберет сам тем же способом */
    @Query('pick') pick?: string,
  ) {
    const winner = await this.winnersService.findOne(id, streamer.id);
    await this.winnersService.reroll(id, streamer.id, dto.reason);
    if (pick !== '0') await this.selectWinnerUseCase.run(winner.giveawayId);
    return this.winnersService.findByGiveaway(winner.giveawayId, streamer.id);
  }

  @Post(':id/block')
  @RequireAssistantPermission('manageBlocklist')
  async block(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    return this.winnersService.block(id, streamer.id);
  }
}
