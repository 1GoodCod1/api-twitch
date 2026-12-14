import { StreamerProfileService } from './streamer-profile.service.js';
import { BadRequestException, Controller, Get, Param, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  LeaderboardService,
  METRICS,
  PERIODS,
  SOURCES,
  type Metric,
  type Period,
  type Source,
} from './leaderboard.service.js';

const LOGIN_RE = /^[a-z0-9_]{2,25}$/;
const SEARCH_RE = /^[a-z0-9_]{1,25}$/;

function pick<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  if (value === undefined || value === '') return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new BadRequestException('Invalid filter');
}

/** Публичные рейтинги зрителей и список стримеров платформы. Ответы кэшируются в Redis. */
@Throttle({ default: { limit: 60, ttl: 60000 } })
@Controller('public')
export class LeaderboardController {
  constructor(
    private readonly leaderboardService: LeaderboardService,
    private readonly profiles: StreamerProfileService,
  ) {}

  @Get('leaderboard')
  async leaderboard(
    @Query('metric') metric?: string,
    @Query('channel') channel?: string,
    @Query('period') period?: string,
    @Query('source') source?: string,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const ch = (channel ?? '').trim().toLowerCase();
    if (ch && ch !== 'all' && !LOGIN_RE.test(ch)) throw new BadRequestException('Invalid channel');
    const search = (q ?? '').trim().toLowerCase();
    if (search && !SEARCH_RE.test(search)) throw new BadRequestException('Invalid search');
    const lim = Math.min(100, Math.max(1, parseInt(limit ?? '50', 10) || 50));
    const off = Math.min(10_000, Math.max(0, parseInt(offset ?? '0', 10) || 0));
    return this.leaderboardService.leaderboard({
      metric: pick<Metric>(metric, METRICS, 'wins'),
      channel: ch && ch !== 'all' ? ch : null,
      period: pick<Period>(period, PERIODS, 'all'),
      source: pick<Source>(source, SOURCES, 'all'),
      q: search || null,
      limit: lim,
      offset: off,
    });
  }

  @Get('leaderboard/channels')
  async channels() {
    return this.leaderboardService.channels();
  }

  @Get('streamers')
  async streamers() {
    return this.leaderboardService.streamers();
  }

  /** Публичная страница стримера: сколько раздал, кому, насколько честно */
  @Get('streamers/:login')
  async profile(@Param('login') login: string) {
    if (!login || login.length > 40 || !/^@?[a-zA-Z0-9_]+$/.test(login.trim())) {
      throw new BadRequestException('Invalid login');
    }
    return this.profiles.profile(login);
  }
}
