import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { AdminGuard } from '../auth/guards/admin.guard.js';
import { StreamerInvitesService } from './streamer-invites.service.js';
import type { Streamer } from '@prisma/client';

interface CreateInviteBody {
  ttlDays?: number;
}

/**
 * Тот же префикс `admin`, что у AdminController, но литеральные пути `streamer-invites`
 * должны идти в одном модуле и регистрироваться раньше `admin/:resource`, иначе POST/GET
 * перехватывает generic CRUD с ошибкой «Resource streamer-invites is not allowed».
 */
@Controller('admin')
@UseGuards(JwtAuthGuard, AdminGuard)
@Throttle({ default: { limit: 30, ttl: 60000 } })
export class StreamerInvitesAdminController {
  constructor(
    private invites: StreamerInvitesService,
    private configService: ConfigService,
  ) {}

  @Post('streamer-invites')
  async create(@Body() body: CreateInviteBody, @Req() req: Request) {
    const user = req.user as Streamer | undefined;
    const ttlDays =
      typeof body?.ttlDays === 'number' && body.ttlDays > 0 && body.ttlDays <= 90
        ? body.ttlDays
        : undefined;

    const invite = await this.invites.create({
      ttlDays,
      createdByUserId: user?.id,
    });

    const frontendUrl =
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001';
    return {
      id: invite.id,
      token: invite.token,
      expiresAt: invite.expiresAt,
      url: `${frontendUrl}/streamer/login?invite=${invite.token}`,
    };
  }

  @Get('streamer-invites')
  async list() {
    return this.invites.list({ onlyActive: false });
  }

  @Delete('streamer-invites/:id')
  async revoke(@Param('id') id: string) {
    await this.invites.revoke(id);
    return { success: true };
  }
}
