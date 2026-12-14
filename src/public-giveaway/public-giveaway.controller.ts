import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Req,
  ValidationPipe,
  UsePipes,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { BruteForceGuard } from '../common/guards/brute-force.guard.js';
import { getClientIp } from '../common/utils/client-ip.util.js';
import { PublicGiveawayService } from './public-giveaway.service.js';
import {
  CreatePublicGiveawayDto,
  DrawPublicGiveawayDto,
  OwnerActionDto,
} from './dto/public-giveaway.dto.js';

/**
 * Публичные эндпоинты быстрого розыгрыша (без авторизации).
 * Управление (draw/stop) защищено ownerToken, который выдаётся при создании.
 */
@Throttle({ default: { limit: 30, ttl: 60000 } })
@Controller('public/quick')
export class PublicGiveawayController {
  constructor(private readonly service: PublicGiveawayService) {}

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseInterceptors(BruteForceGuard)
  @Post()
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  create(@Body() dto: CreatePublicGiveawayDto, @Req() req: Request) {
    return this.service.create(dto, getClientIp(req));
  }

  @Get(':id')
  get(@Param('id') id: string) {
    this.assertId(id);
    return this.service.getPublic(id);
  }

  @Get(':id/draw')
  getDraw(@Param('id') id: string) {
    this.assertId(id);
    return this.service.getDrawState(id);
  }

  @Post(':id/draw')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  draw(@Param('id') id: string, @Body() dto: DrawPublicGiveawayDto) {
    this.assertId(id);
    return this.service.draw(id, dto.ownerToken, dto.count, dto.reroll === true);
  }

  @Post(':id/stop')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  stop(@Param('id') id: string, @Body() dto: OwnerActionDto) {
    this.assertId(id);
    return this.service.stop(id, dto.ownerToken);
  }

  private assertId(id: string): void {
    if (!id || id.length > 64 || !/^[a-zA-Z0-9-]+$/.test(id)) {
      throw new BadRequestException('Invalid id');
    }
  }
}
