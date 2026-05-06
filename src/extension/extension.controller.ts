import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ExtensionJwtGuard } from './guards/extension-jwt.guard.js';
import { RequireBroadcasterGuard } from './guards/require-broadcaster.guard.js';
import { ExtensionUser } from './decorators/extension-user.decorator.js';
import { ExtensionService } from './extension.service.js';
import { ExtensionViewerService } from './extension-viewer.service.js';
import { ExtensionStreamerService } from './extension-streamer.service.js';
import type { ExtensionJwtPayload } from './dto/extension-payload.dto.js';
import { ExtendGiveawayDto } from '../giveaways/dto/extend-giveaway.dto.js';
import { CreateNoteDto } from '../notes/dto/create-note.dto.js';
import { StartGiveawayDto } from './dto/start-giveaway.dto.js';

@Controller('extension')
@UseGuards(ExtensionJwtGuard)
export class ExtensionController {
  constructor(
    private readonly extensionService: ExtensionService,
    private readonly viewerService: ExtensionViewerService,
    private readonly streamerService: ExtensionStreamerService,
  ) {}

  // ─── Health ──────────────────────────────────────────────────────────────────

  @Get('ping')
  ping(@ExtensionUser() user: ExtensionJwtPayload) {
    return { ok: true, channelId: user.channel_id, role: user.role, hasUserId: !!user.user_id };
  }

  // ─── Streamer (broadcaster only) ─────────────────────────────────────────────

  @Get('streamer/status')
  @UseGuards(RequireBroadcasterGuard)
  async streamerStatus(@ExtensionUser() user: ExtensionJwtPayload) {
    return this.extensionService.getStreamerStatus(user.channel_id);
  }

  @Delete('streamer/disconnect')
  @UseGuards(RequireBroadcasterGuard)
  async disconnectStreamer(@ExtensionUser() user: ExtensionJwtPayload) {
    await this.extensionService.disconnectStreamer(user.channel_id);
    return { ok: true };
  }

  @Get('streamer/active-giveaway')
  @UseGuards(RequireBroadcasterGuard)
  async activeGiveaway(@ExtensionUser() user: ExtensionJwtPayload) {
    const streamer = await this.extensionService.findStreamerByChannelId(user.channel_id);
    if (!streamer) throw new NotFoundException('Streamer not registered');
    const giveaway = await this.streamerService.getActiveGiveaway(streamer.id);
    return { giveaway };
  }

  @Get('streamer/winner/:winnerId/notes')
  @UseGuards(RequireBroadcasterGuard)
  async winnerNotes(
    @ExtensionUser() user: ExtensionJwtPayload,
    @Param('winnerId', ParseUUIDPipe) winnerId: string,
  ) {
    const streamer = await this.extensionService.findStreamerByChannelId(user.channel_id);
    if (!streamer) throw new NotFoundException('Streamer not registered');
    const notes = await this.streamerService.listWinnerNotes(streamer.id, winnerId);
    return { notes };
  }

  @Post('streamer/notes')
  @UseGuards(RequireBroadcasterGuard)
  async createWinnerNote(
    @ExtensionUser() user: ExtensionJwtPayload,
    @Body() body: CreateNoteDto,
  ) {
    const streamer = await this.extensionService.findStreamerByChannelId(user.channel_id);
    if (!streamer) throw new NotFoundException('Streamer not registered');
    const note = await this.streamerService.createWinnerNote(streamer.id, body.winnerId, body.note);
    return { note };
  }

  @Get('streamer/winner-history')
  @UseGuards(RequireBroadcasterGuard)
  async winnerHistory(@ExtensionUser() user: ExtensionJwtPayload, @Query('limit') limitRaw?: string) {
    const streamer = await this.extensionService.findStreamerByChannelId(user.channel_id);
    if (!streamer) throw new NotFoundException('Streamer not registered');
    const parsed = limitRaw ? Number.parseInt(limitRaw, 10) : 20;
    const limit = Number.isFinite(parsed) ? Math.min(Math.max(1, parsed), 100) : 20;
    const winners = await this.streamerService.getRecentWinnersForExtension(streamer.id, limit);
    return { winners };
  }

  @Post('streamer/giveaway/start')
  @UseGuards(RequireBroadcasterGuard)
  async startGiveaway(
    @ExtensionUser() user: ExtensionJwtPayload,
    @Body() body: StartGiveawayDto,
  ) {
    const streamer = await this.extensionService.findStreamerByChannelId(user.channel_id);
    if (!streamer) throw new NotFoundException('Streamer not registered — complete OAuth first');
    const giveaway = await this.streamerService.startGiveaway(streamer.id, user.channel_id, body);
    return { giveaway };
  }

  @Post('streamer/giveaway/:id/extend')
  @UseGuards(RequireBroadcasterGuard)
  async extendGiveaway(
    @ExtensionUser() user: ExtensionJwtPayload,
    @Param('id', ParseUUIDPipe) giveawayId: string,
    @Body() body: ExtendGiveawayDto,
  ) {
    const streamer = await this.extensionService.findStreamerByChannelId(user.channel_id);
    if (!streamer) throw new NotFoundException('Streamer not registered');
    const giveaway = await this.streamerService.extendGiveaway(streamer.id, giveawayId, body.additionalMinutes);
    return { giveaway };
  }

  @Post('streamer/giveaway/:id/stop')
  @UseGuards(RequireBroadcasterGuard)
  async stopGiveaway(
    @ExtensionUser() user: ExtensionJwtPayload,
    @Param('id', ParseUUIDPipe) giveawayId: string,
  ) {
    const streamer = await this.extensionService.findStreamerByChannelId(user.channel_id);
    if (!streamer) throw new NotFoundException('Streamer not registered');
    await this.streamerService.stopGiveaway(streamer.id, user.channel_id, giveawayId);
    return { ok: true };
  }

  @Post('streamer/giveaway/:id/roll')
  @UseGuards(RequireBroadcasterGuard)
  async rollWinner(
    @ExtensionUser() user: ExtensionJwtPayload,
    @Param('id', ParseUUIDPipe) giveawayId: string,
  ) {
    const streamer = await this.extensionService.findStreamerByChannelId(user.channel_id);
    if (!streamer) throw new NotFoundException('Streamer not registered');
    await this.streamerService.rollWinner(streamer.id, user.channel_id, giveawayId);
    const giveaway = await this.streamerService.getActiveGiveaway(streamer.id);
    return { giveaway };
  }

  @Post('streamer/giveaway/:giveawayId/winner/:winnerId/reroll')
  @UseGuards(RequireBroadcasterGuard)
  async rerollWinnerSlot(
    @ExtensionUser() user: ExtensionJwtPayload,
    @Param('giveawayId', ParseUUIDPipe) giveawayId: string,
    @Param('winnerId', ParseUUIDPipe) winnerId: string,
  ) {
    const streamer = await this.extensionService.findStreamerByChannelId(user.channel_id);
    if (!streamer) throw new NotFoundException('Streamer not registered');
    await this.streamerService.rerollWinnerSlot(streamer.id, user.channel_id, giveawayId, winnerId);
    const giveaway = await this.streamerService.getActiveGiveaway(streamer.id);
    return { giveaway };
  }

  // ─── Viewer (any role) ───────────────────────────────────────────────────────

  @Get('viewer/state')
  async viewerState(@ExtensionUser() user: ExtensionJwtPayload) {
    const state = await this.viewerService.getViewerState(
      user.channel_id,
      user.user_id ?? null,
    );
    return { state: { ...state, extensionRole: user.role } };
  }

  @Post('viewer/join')
  async joinGiveaway(@ExtensionUser() user: ExtensionJwtPayload) {
    if (!user.user_id) {
      return { ok: false, message: 'Share your identity to join' };
    }
    const result = await this.viewerService.joinGiveaway(user.channel_id, user.user_id);
    return { ok: true, ...result };
  }

  @Post('viewer/claim')
  async claimWin(@ExtensionUser() user: ExtensionJwtPayload) {
    if (!user.user_id) {
      return { ok: false, message: 'Share your identity to claim the win' };
    }

    const state = await this.viewerService.getViewerState(user.channel_id, user.user_id);
    if (!state.giveaway || !state.isWinner) {
      return { ok: false, message: 'No win to claim' };
    }

    await this.viewerService.claimWin(state.giveaway.id, user.user_id);
    return { ok: true };
  }
}
