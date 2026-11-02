import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { ViewerJwtAuthGuard } from '../auth/guards/viewer-jwt-auth.guard.js';
import { FairnessService } from './fairness.service.js';

@Controller()
export class FairnessController {
  constructor(private readonly fairnessService: FairnessService) {}

  /**
   * Личный кабинет зрителя (/viewer/dashboard): все участия зрителя + результаты роллов + Provably Fair.
   */
  @Get('fairness/viewer/participations')
  @UseGuards(ViewerJwtAuthGuard)
  async getMyParticipations(@Req() req: Request) {
    const viewer = req.user as { twitchUserId?: string } | undefined;
    if (!viewer?.twitchUserId) {
      throw new UnauthorizedException('Viewer session missing twitchUserId');
    }
    return this.fairnessService.getViewerParticipations(viewer.twitchUserId);
  }

  /**
   * Публичный сертификат честности розыгрыша — доступен всем без авторизации (/fairness/:giveawayId).
   */
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('public/fairness/:giveawayId')
  async getPublicCertificate(
    @Param('giveawayId') giveawayId: string,
    @Query('search') search?: string,
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
    @Query('viewerTwitchId') viewerTwitchId?: string,
  ) {
    const limit = limitRaw ? Math.min(200, Math.max(1, parseInt(limitRaw, 10) || 100)) : 100;
    const offset = offsetRaw ? Math.max(0, parseInt(offsetRaw, 10) || 0) : 0;
    return this.fairnessService.getPublicCertificate(giveawayId, {
      search,
      limit,
      offset,
      viewerTwitchId,
    });
  }

  /**
   * Канонический пул билетов розыгрыша для независимой проверки SHA-256 хэша пула прямо в браузере.
   */
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get('public/fairness/:giveawayId/pool')
  async getPublicPool(
    @Param('giveawayId') giveawayId: string,
    @Query('rollIndex') rollIndexRaw?: string,
  ) {
    const rollIndex = rollIndexRaw ? Math.max(1, parseInt(rollIndexRaw, 10) || 1) : undefined;
    return this.fairnessService.getPublicPoolForVerification(giveawayId, rollIndex);
  }

  /**
   * Публичный список участий пользователя по его Twitch ID (для публичных профилей/истории).
   */
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get('public/fairness/user/:twitchUserId/participations')
  async getPublicUserParticipations(@Param('twitchUserId') twitchUserId: string) {
    if (!twitchUserId || twitchUserId.length > 32 || !/^\d+$/.test(twitchUserId.trim())) {
      throw new BadRequestException('Invalid twitchUserId');
    }
    return this.fairnessService.getViewerParticipations(twitchUserId.trim());
  }
}

