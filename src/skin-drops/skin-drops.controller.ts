import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import type { Streamer } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequireAssistantPermission } from '../auth/decorators/require-assistant-permission.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { SkinDropsService } from './skin-drops.service.js';
import { RadarService, cleanIds } from '../radar/radar.service.js';

/** Раздачи скинов — управление стримером (и ассистентом с правом на розыгрыши). */
@Controller('skin-drops')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class SkinDropsController {
  constructor(
    private readonly drops: SkinDropsService,
    private readonly radar: RadarService,
  ) {}

  @Get()
  list(@CurrentUser() streamer: Streamer) {
    return this.drops.listForStreamer(streamer.id);
  }

  @Get('config')
  config() {
    return this.drops.config();
  }

  @Post()
  @RequireAssistantPermission('manageGiveaways')
  create(@CurrentUser() streamer: Streamer, @Body() body: Record<string, unknown>) {
    return this.drops.create(streamer.id, { skinId: undefined, ...(body ?? {}) });
  }

  /** Радар твинков: связи и подозрительные участники раздачи */
  @Get(':id/radar')
  radarReport(@CurrentUser() streamer: Streamer, @Param('id') id: string) {
    return this.radar.cached(`sd:${streamer.id}:${id}`, async () => {
      const src = await this.drops.radarSource(streamer.id, id);
      return this.radar.analyze(streamer.id, id, src.rows, {
        canExclude: src.drop.canExclude,
        winners: src.winners,
        excluded: src.excludedCount,
        hasIp: true,
      });
    });
  }

  @Post(':id/radar/exclude')
  @RequireAssistantPermission('manageGiveaways')
  async radarExclude(
    @CurrentUser() streamer: Streamer,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const res = await this.drops.excludeEntries(streamer.id, id, cleanIds(body?.uids));
    if (body?.block === true) await this.radar.blockAll(streamer.id, [...res.names.entries()]);
    this.radar.dropCache(`sd:${streamer.id}:${id}`);
    return { excluded: res.excluded };
  }

  @Get(':id')
  detail(@CurrentUser() streamer: Streamer, @Param('id') id: string) {
    return this.drops.detailForStreamer(streamer.id, id);
  }

  @Post(':id/draw')
  @RequireAssistantPermission('manageGiveaways')
  draw(@CurrentUser() streamer: Streamer, @Param('id') id: string) {
    return this.drops.drawNow(streamer.id, id);
  }

  @Post(':id/extend')
  @RequireAssistantPermission('manageGiveaways')
  extend(
    @CurrentUser() streamer: Streamer,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.drops.extend(streamer.id, id, body?.minutes);
  }

  @Post(':id/cancel')
  @RequireAssistantPermission('manageGiveaways')
  cancel(@CurrentUser() streamer: Streamer, @Param('id') id: string) {
    return this.drops.cancel(streamer.id, id);
  }

  @Patch(':id/winners/:winnerId')
  @RequireAssistantPermission('manageGiveaways')
  delivered(
    @CurrentUser() streamer: Streamer,
    @Param('id') id: string,
    @Param('winnerId') winnerId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.drops.setDelivered(streamer.id, id, winnerId, body?.delivered);
  }

  @Post(':id/winners/:winnerId/reroll')
  @RequireAssistantPermission('manageGiveaways')
  reroll(
    @CurrentUser() streamer: Streamer,
    @Param('id') id: string,
    @Param('winnerId') winnerId: string,
  ) {
    return this.drops.reroll(streamer.id, id, winnerId);
  }
}
