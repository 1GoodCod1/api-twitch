import { Controller, Get, Param, Post, Query, Body, ValidationPipe, UsePipes, UseInterceptors, BadRequestException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { PublicService } from './public.service.js';
import { WinnersService } from '../winners/winners.service.js';
import { WinnerRespondDto } from './dto/winner-respond.dto.js';
import { TwitchUsernameParamDto, TwitchSearchQueryDto } from './dto/twitch-search.dto.js';
import { BruteForceGuard } from '../common/guards/brute-force.guard.js';

@Throttle({ default: { limit: 30, ttl: 60000 } })
@Controller('public')
export class PublicController {
  constructor(
    private publicService: PublicService,
    private winnersService: WinnersService,
  ) {}

  @Get('stats')
  async getGlobalStats() {
    return this.publicService.getGlobalStats();
  }

  @Get('giveaways/active')
  async getActiveGiveaways() {
    return this.publicService.getActiveGiveaways();
  }
  @Get('twitch/user/:userId/stats')
  async getTwitchUserStats(
    @Param('userId') userId: string,
    @Query('streamerChannelId') streamerChannelId?: string,
  ) {
    if (!userId || userId.length > 20) {
      throw new BadRequestException('Invalid userId');
    }
    return this.publicService.getTwitchUserStats(userId, streamerChannelId);
  }

  @Get('twitch/user/:username')
  @UsePipes(new ValidationPipe({ transform: true }))
  async findTwitchUser(@Param() params: TwitchUsernameParamDto) {
    return this.publicService.findTwitchUserByUsername(params.username);
  }

  @Get('twitch/user/by-id/:userId/follows')
  async getTwitchUserFollows(
    @Param('userId') userId: string,
    @Query('force') force?: string,
  ) {
    if (!userId?.trim()) throw new BadRequestException('userId is required');
    const shouldForce = force === 'true' || force === '1';
    return this.publicService.getTwitchUserFollows(userId.trim(), shouldForce);
  }

  @Get('twitch/search')
  @UsePipes(new ValidationPipe({ transform: true }))
  async searchTwitchUsers(@Query() query: TwitchSearchQueryDto) {
    return this.publicService.searchTwitchUsers(query.q);
  }

  @Get('streams/live')
  async getStreamersLive(@Query('channelIds') channelIds?: string) {
    if (!channelIds) return {};
    const ids = channelIds
      .split(',')
      .map((s) => s.trim())
      .filter((id) => /^\d+$/.test(id))
      .slice(0, 100);
    if (!ids.length) return {};
    return this.publicService.getStreamersLiveStatus(ids);
  }

  @Get('stream/:channelId/live')
  async getStreamerLive(@Param('channelId') channelId: string) {
    if (!channelId || channelId.length > 20 || !/^\d+$/.test(channelId)) {
      return { live: false };
    }
    return this.publicService.getStreamerLiveStatus(channelId);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @UseInterceptors(BruteForceGuard)
  @Get('winner/:token')
  async getWinnerByToken(@Param('token') token: string) {
    if (!token || token.length < 32 || token.length > 64 || !/^[a-f0-9]+$/.test(token)) {
      return { error: 'Invalid token format' };
    }
    return this.winnersService.findWinnerByToken(token);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseInterceptors(BruteForceGuard)
  @Post('winner/:token/respond')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async winnerRespond(
    @Param('token') token: string,
    @Body() body: WinnerRespondDto,
  ) {
    if (!token || token.length < 32 || token.length > 64 || !/^[a-f0-9]+$/.test(token)) {
      return { success: false, error: 'Invalid token format' };
    }
    return this.winnersService.respondByToken(token, body.message);
  }
}
