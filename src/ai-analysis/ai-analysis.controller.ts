import { Controller, Get, Post, Param, UseGuards, Query, ParseUUIDPipe } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { StreamerGuard } from '../auth/guards/streamer.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { Streamer } from '@prisma/client';
import { AiAnalysisService } from './ai-analysis.service';
import { WinnersService } from '../winners/winners.service';

@Controller('ai-analysis')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class AiAnalysisController {
  constructor(
    private aiAnalysisService: AiAnalysisService,
    private winnersService: WinnersService,
  ) {}

  @Post('analyze/:userId')
  async analyze(
    @CurrentUser() streamer: Streamer,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query('winnerId') winnerId?: string,
  ) {
    // Если указан winnerId, проверяем что winner принадлежит стримеру
    if (winnerId) {
      await this.winnersService.findOne(winnerId, streamer.id);
    }
    return this.aiAnalysisService.analyzeUser(userId, winnerId);
  }

  @Get(':userId')
  async getAnalysis(
    @CurrentUser() streamer: Streamer,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query('winnerId') winnerId?: string,
  ) {
    // Если указан winnerId, проверяем что winner принадлежит стримеру
    if (winnerId) {
      await this.winnersService.findOne(winnerId, streamer.id);
    }
    return this.aiAnalysisService.getAnalysis(userId, winnerId);
  }
}
