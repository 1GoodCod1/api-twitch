import {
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
import { Throttle } from '@nestjs/throttler';
import type { Streamer } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequireAssistantPermission } from '../auth/decorators/require-assistant-permission.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { StreamersService } from '../streamers/streamers.service.js';
import { CreateStreamerSiteDto, PatchStreamerSiteDto } from './dto/streamer-site.dto.js';
import { StreamerSitesService } from './streamer-sites.service.js';

@Controller('sites')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class StreamerSitesController {
  constructor(
    private sites: StreamerSitesService,
    private streamersService: StreamersService,
  ) {}

  @Get()
  async list(@CurrentUser() streamer: Streamer) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.sites.list(streamer.id);
  }

  /** Иконка сайта по ссылке — для кнопки «Взять лого с сайта» */
  @Get('favicon')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  favicon(@Query('url') url: string) {
    return this.sites.favicon(url);
  }

  @Post()
  @RequireAssistantPermission('manageDeposits')
  async create(@CurrentUser() streamer: Streamer, @Body() dto: CreateStreamerSiteDto) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.sites.create(streamer.id, dto);
  }

  @Patch(':id')
  @RequireAssistantPermission('manageDeposits')
  async patch(
    @CurrentUser() streamer: Streamer,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PatchStreamerSiteDto,
  ) {
    return this.sites.patch(streamer.id, id, dto);
  }

  @Delete(':id')
  @RequireAssistantPermission('manageDeposits')
  async remove(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    await this.sites.remove(streamer.id, id);
    return { ok: true };
  }
}
