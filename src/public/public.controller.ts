import { Controller, Get, Param, Post, Query, Body, ValidationPipe, UsePipes, UseInterceptors, BadRequestException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { PublicService } from './public.service';
import { WinnersService } from '../winners/winners.service';
import { WinnerRespondDto } from './dto/winner-respond.dto';
import { TwitchUsernameParamDto, TwitchSearchQueryDto } from './dto/twitch-search.dto';
import { BruteForceGuard } from '../common/guards/brute-force.guard';

/** Строже глобального: 30 запросов в минуту с одного IP на все /public/* */
@Throttle({ default: { limit: 30, ttl: 60000 } })
@Controller('public')
export class PublicController {
  constructor(
    private publicService: PublicService,
    private winnersService: WinnersService,
  ) {}

  @Get('giveaways/active')
  async getActiveGiveaways() {
    return this.publicService.getActiveGiveaways();
  }

  /** Более специфичный маршрут — до twitch/user/:username, иначе Nest может отдать 404 */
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

  @Get('twitch/search')
  @UsePipes(new ValidationPipe({ transform: true }))
  async searchTwitchUsers(@Query() query: TwitchSearchQueryDto) {
    return this.publicService.searchTwitchUsers(query.q);
  }

  @Get('stream/:channelId/live')
  async getStreamerLive(@Param('channelId') channelId: string) {
    // channelId is Twitch user ID (numeric string), validate length
    if (!channelId || channelId.length > 20 || !/^\d+$/.test(channelId)) {
      return { live: false };
    }
    return this.publicService.getStreamerLiveStatus(channelId);
  }

  // Строже rate limit для winner endpoints (защита от brute force)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @UseInterceptors(BruteForceGuard)
  @Get('winner/:token')
  async getWinnerByToken(@Param('token') token: string) {
    // Validate token format (should be hex string, 32-64 chars)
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
    // Validate token format
    if (!token || token.length < 32 || token.length > 64 || !/^[a-f0-9]+$/.test(token)) {
      return { success: false, error: 'Invalid token format' };
    }
    return this.winnersService.respondByToken(token, body.message);
  }
}
