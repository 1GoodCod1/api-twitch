import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import type { Streamer } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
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

  @Get('winner/:winnerId')
  async byWinner(@CurrentUser() streamer: Streamer, @Param('winnerId', ParseUUIDPipe) winnerId: string) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.deposits.byWinner(streamer.id, winnerId);
  }

  @Post()
  async create(@CurrentUser() streamer: Streamer, @Body() dto: CreateDepositDto) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.deposits.create(streamer.id, dto);
  }

  @Patch(':id')
  async patch(
    @CurrentUser() streamer: Streamer,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PatchDepositDto,
  ) {
    return this.deposits.patch(streamer.id, id, dto);
  }

  @Delete(':id')
  async remove(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    await this.deposits.remove(streamer.id, id);
    return { ok: true };
  }
}
