import { Controller, Get, Param, UseGuards, Query, ParseUUIDPipe } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { StreamerGuard } from '../auth/guards/streamer.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ParticipantsService } from './participants.service';
import type { Streamer } from '@prisma/client';
import { GiveawaysService } from '../giveaways/giveaways.service';

@Controller('participants')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class ParticipantsController {
  constructor(
    private participantsService: ParticipantsService,
    private giveawaysService: GiveawaysService,
  ) {}

  @Get('giveaway/:giveawayId')
  async getParticipants(
    @CurrentUser() streamer: Streamer,
    @Param('giveawayId', ParseUUIDPipe) giveawayId: string,
    @Query('eligible') eligibleOnly?: string,
  ) {
    // Проверяем, что giveaway принадлежит текущему стримеру
    await this.giveawaysService.findOne(giveawayId, streamer.id);
    const eligible = eligibleOnly === 'true';
    return this.participantsService.getParticipants(giveawayId, eligible);
  }

  @Get('giveaway/:giveawayId/count')
  async getParticipantCount(
    @CurrentUser() streamer: Streamer,
    @Param('giveawayId', ParseUUIDPipe) giveawayId: string,
    @Query('eligible') eligibleOnly?: string,
  ) {
    // Проверяем, что giveaway принадлежит текущему стримеру
    await this.giveawaysService.findOne(giveawayId, streamer.id);
    const eligible = eligibleOnly === 'true';
    return this.participantsService.getParticipantCount(giveawayId, eligible);
  }
}
