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
import { LuckBalanceService } from './luck-balance.service.js';

@Controller()
export class FairnessController {
  constructor(
    private readonly fairnessService: FairnessService,
    private readonly luckBalance: LuckBalanceService,
  ) {}

  /**
   * Калибровка честности: факт побед против ожидания по шансам, по каналу или по всему сайту.
   * Объявлен до :giveawayId, чтобы «calibration» не принимался за id розыгрыша.
   */
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get('public/fairness/calibration')
  async getCalibration(@Query('channel') channel?: string, @Query('days') days?: string) {
    if (channel && (channel.length > 40 || !/^@?[a-zA-Z0-9_]+$/.test(channel.trim()))) {
      throw new BadRequestException('Invalid channel');
    }
    return this.luckBalance.calibration(channel ?? null, days ? parseInt(days, 10) : 30);
  }

  /** Разбор веса участника по балансу удачи — все входные события, чтобы пересчитать в браузере */
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('public/fairness/:giveawayId/luck/:twitchUserId')
  async getLuckBreakdown(
    @Param('giveawayId') giveawayId: string,
    @Param('twitchUserId') twitchUserId: string,
  ) {
    if (giveawayId.length > 64 || twitchUserId.length > 64) {
      throw new BadRequestException('Invalid id');
    }
    return this.fairnessService.getLuckBreakdown(giveawayId.trim(), twitchUserId.trim());
  }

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

  /** Мои билеты в розыгрыше или раздаче: сколько и почему (баланс удачи) */
  @Get('fairness/viewer/luck/:giveawayId')
  @UseGuards(ViewerJwtAuthGuard)
  async getMyLuck(@Req() req: Request, @Param('giveawayId') giveawayId: string) {
    const viewer = req.user as { twitchUserId?: string } | undefined;
    if (!viewer?.twitchUserId)
      throw new UnauthorizedException('Viewer session missing twitchUserId');
    if (!giveawayId || giveawayId.length > 64) throw new BadRequestException('Invalid id');
    return {
      luck: await this.fairnessService.getViewerLuck(giveawayId.trim(), viewer.twitchUserId),
    };
  }

  /**
   * Лента последних победителей для /fairness.
   */
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('public/fairness')
  async listRecent(@Query('channel') channel?: string, @Query('date') date?: string) {
    return this.fairnessService.listRecentFairness({ channel, date });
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
