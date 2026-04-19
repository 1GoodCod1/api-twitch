import { Controller, Get, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { Streamer } from '@prisma/client';
import { StreamersService } from './streamers.service.js';

@Controller('streamers')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class StreamersController {
  constructor(private streamersService: StreamersService) {}

  @Get('me')
  async getMyStreamer(@CurrentUser() streamer: Streamer) {
    return this.streamersService.findById(streamer.id);
  }
}
