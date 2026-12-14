import { Body, Controller, Delete, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { AdminGuard } from '../auth/guards/admin.guard.js';
import { StreamerInvitesService } from '../streamer-invites/streamer-invites.service.js';
import { AdminPanelService } from './admin-panel.service.js';
import { AdminAuditService, actorFromRequest } from './admin-audit.service.js';

const num = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : undefined;

/**
 * Админка: обзор, стримеры, зрители, розыгрыши, приглашения, журнал.
 * Регистрируется раньше AdminController, иначе `admin/:resource/:id` перехватит `admin/panel/...`.
 * Каждое действие, которое что-то меняет, пишется в журнал.
 */
@Controller('admin/panel')
@UseGuards(JwtAuthGuard, AdminGuard)
@Throttle({ default: { limit: 120, ttl: 60000 } })
export class AdminPanelController {
  constructor(
    private readonly panel: AdminPanelService,
    private readonly audit: AdminAuditService,
    private readonly invites: StreamerInvitesService,
    private readonly config: ConfigService,
  ) {}

  @Get('overview')
  overview() {
    return this.panel.overview();
  }

  @Get('health')
  health(@Query('force') force?: string) {
    return this.panel.health(force === '1');
  }

  /* Стримеры */

  @Get('streamers')
  streamers(@Query() q: Record<string, unknown>) {
    return this.panel.listStreamers({
      search: str(q.search),
      filter: str(q.filter),
      page: num(q.page),
      perPage: num(q.perPage),
    });
  }

  @Get('streamers/:id')
  streamer(@Param('id') id: string) {
    return this.panel.streamerDetail(id);
  }

  @Post('streamers/:id/role')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  setRole(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    return this.panel.setStreamerRole(actorFromRequest(req), id, body?.role, body?.confirm);
  }

  @Post('streamers/:id/active')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  setActive(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() req: Request) {
    return this.panel.setStreamerActive(actorFromRequest(req), id, body?.isActive, body?.confirm);
  }

  @Post('streamers/:id/logout')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  logout(@Param('id') id: string, @Req() req: Request) {
    return this.panel.logoutStreamerEverywhere(actorFromRequest(req), id);
  }

  /* Зрители */

  @Get('viewers')
  viewers(@Query('q') q?: string) {
    return this.panel.searchViewers(typeof q === 'string' ? q.slice(0, 60) : '');
  }

  @Get('viewers/:twitchUserId')
  viewer(@Param('twitchUserId') twitchUserId: string) {
    return this.panel.viewerDetail(twitchUserId);
  }

  /* Розыгрыши */

  @Get('giveaways')
  giveaways(@Query() q: Record<string, unknown>) {
    return this.panel.listGiveaways({
      search: str(q.search),
      status: str(q.status),
      streamerId: str(q.streamerId),
      page: num(q.page),
      perPage: num(q.perPage),
    });
  }

  @Get('giveaways/:id')
  giveaway(@Param('id') id: string) {
    return this.panel.giveawayDetail(id);
  }

  @Post('giveaways/:id/end')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  endGiveaway(@Param('id') id: string, @Req() req: Request) {
    return this.panel.endGiveaway(actorFromRequest(req), id, 'end');
  }

  @Post('giveaways/:id/cancel')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  cancelGiveaway(@Param('id') id: string, @Req() req: Request) {
    return this.panel.endGiveaway(actorFromRequest(req), id, 'cancel');
  }

  /* Приглашения */

  @Get('invites')
  listInvites() {
    return this.panel.listInvites();
  }

  @Post('invites')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async createInvite(@Body() body: Record<string, unknown>, @Req() req: Request) {
    const actor = actorFromRequest(req);
    const ttl = num(body?.ttlDays);
    const ttlDays = ttl && ttl >= 1 && ttl <= 90 ? Math.floor(ttl) : undefined;
    const note = typeof body?.note === 'string' ? body.note : null;
    const invite = await this.invites.create({ ttlDays, createdByUserId: actor.id, note });
    await this.audit.log(actor, {
      action: 'create_invite',
      resource: 'invites',
      resourceId: invite.id,
      summary: `Приглашение на ${ttlDays ?? 7} дн.${note?.trim() ? ` — ${note.trim().slice(0, 80)}` : ''}`,
    });
    const frontendUrl = this.config.get<string>('FRONTEND_URL') || 'http://localhost:3001';
    return {
      id: invite.id,
      token: invite.token,
      expiresAt: invite.expiresAt,
      url: `${frontendUrl}/streamer/login?invite=${invite.token}`,
    };
  }

  @Delete('invites/:id')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async revokeInvite(@Param('id') id: string, @Req() req: Request) {
    await this.invites.revoke(id);
    await this.audit.log(actorFromRequest(req), {
      action: 'revoke_invite',
      resource: 'invites',
      resourceId: id,
      summary: 'Приглашение отозвано',
    });
    return { success: true };
  }

  /* Журнал */

  @Get('audit')
  auditList(@Query() q: Record<string, unknown>) {
    return this.audit.list({
      resource: str(q.resource),
      resourceId: str(q.resourceId),
      action: str(q.action),
      search: str(q.search),
      page: num(q.page),
      perPage: num(q.perPage),
    });
  }
}
