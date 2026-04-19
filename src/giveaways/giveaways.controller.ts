import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  ParseUUIDPipe,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { GiveawaysService } from './giveaways.service.js';
import { CreateGiveawayDto } from './dto/create-giveaway.dto.js';
import { UpdateGiveawayDto } from './dto/update-giveaway.dto.js';
import { ExtendGiveawayDto } from './dto/extend-giveaway.dto.js';
import type { Streamer } from '@prisma/client';
import { StreamersService } from '../streamers/streamers.service.js';

@Controller('giveaways')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class GiveawaysController {
  constructor(
    private giveawaysService: GiveawaysService,
    private streamersService: StreamersService,
  ) {}

  @Post()
  async create(@CurrentUser() streamer: Streamer, @Body() createDto: CreateGiveawayDto) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.giveawaysService.create(streamer.id, createDto);
  }

  @Get()
  async findAll(@CurrentUser() streamer: Streamer) {
    return this.giveawaysService.findAll(streamer?.id);
  }

  @Get(':id')
  async findOne(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    return this.giveawaysService.findOne(id, streamer?.id);
  }

  @Patch(':id')
  async update(
    @CurrentUser() streamer: Streamer,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateDto: UpdateGiveawayDto,
  ) {
    return this.giveawaysService.update(id, updateDto, streamer.id);
  }

  @Post('end-all')
  async endAll(@CurrentUser() streamer: Streamer) {
    return this.giveawaysService.endAllActive(streamer.id);
  }

  @Post(':id/start')
  async start(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    return this.giveawaysService.start(id, streamer.id);
  }

  @Post(':id/end')
  async end(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    return this.giveawaysService.end(id, streamer.id);
  }

  @Post(':id/select-winner')
  async selectWinner(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    return this.giveawaysService.selectWinnerOnly(id, streamer.id);
  }

  @Post(':id/cancel')
  async cancel(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    return this.giveawaysService.cancel(id, streamer.id);
  }

  @Post(':id/restart')
  async restart(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() streamer: Streamer,
  ) {
    return this.giveawaysService.restart(id, streamer.id);
  }

  @Post(':id/extend')
  async extend(
    @CurrentUser() streamer: Streamer,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() extendDto: ExtendGiveawayDto,
  ) {
    return this.giveawaysService.extend(id, streamer.id, extendDto);
  }

  @Delete(':id')
  async remove(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    await this.giveawaysService.delete(id, streamer.id);
    return { message: 'Giveaway deleted successfully' };
  }
}
