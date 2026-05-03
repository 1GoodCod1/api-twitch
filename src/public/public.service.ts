import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { TwitchService, type HelixUserSummary } from '../twitch/twitch.service.js';
import { TwitchGraphqlService, type TwitchGqlBadge } from '../twitch/twitch-graphql.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import type { TwitchChannelSearchHit } from '../websocket/websocket-events.types.js';

const STATS_CACHE_TTL_SEC = 120; // 2 min — ответ «мигом» при повторном открытии модалки

export interface TwitchUserStats {
  id: string;
  username: string;
  displayName: string;
  avatar?: string;
  accountAgeDays: number;
  createdAt?: Date;
  followage?: number;
  followedAt?: string;
  followersCount?: number;
  followingCount?: number;
  winsHistory?: Array<{
    giveawayId: string;
    giveawayTitle: string;
    streamerName: string;
    wonAt: Date;
  }>;
  winFrequency?: number;
  participationCount?: number;
  winCount?: number;
  messageCount?: number;
  badges?: TwitchGqlBadge[];
}

@Injectable()
export class PublicService {
  private readonly logger = new Logger(PublicService.name);

  constructor(
    private prisma: PrismaService,
    private redisService: RedisService,
    private twitchService: TwitchService,
    private twitchGraphqlService: TwitchGraphqlService,
    private cryptoService: CryptoService,
  ) {}

  async findTwitchUserByUsername(username: string): Promise<HelixUserSummary> {
    // Сначала пробуем через GraphQL (не требует токена приложения, обходит Cloudflare с новыми заголовками)
    try {
      const gqlUser = await this.twitchGraphqlService.getUserByLogin(username);
      if (gqlUser) {
        return {
          id: gqlUser.id,
          login: gqlUser.login,
          display_name: gqlUser.displayName,
          profile_image_url: gqlUser.profileImageURL,
          created_at: gqlUser.createdAt,
          followersCount: gqlUser.followersCount,
          followingCount: gqlUser.followingCount,
        };
      }
    } catch (error) {
      this.logger.debug(`GraphQL search failed for ${username}, falling back to Helix: ${error}`);
    }

    // Если GQL не сработал — пробуем официальный Helix (нужны Client ID/Secret в .env)
    const appAccessToken = await this.getAppAccessToken();
    if (!appAccessToken) {
      throw new ServiceUnavailableException(
        'Twitch API not configured and GraphQL search failed. Check .env or Twitch availability.',
      );
    }

    try {
      const twitchUser = await this.twitchService.getUserByUsername(username, appAccessToken);
      if (!twitchUser) {
        throw new NotFoundException(`Twitch user "${username}" not found`);
      }
      return twitchUser;
    } catch (error: unknown) {
      if (error instanceof NotFoundException || error instanceof ServiceUnavailableException) throw error;

      const statusCode =
        error && typeof error === 'object' && 'statusCode' in error
          ? (error as { statusCode: number }).statusCode
          : undefined;

      if (statusCode === 401 || statusCode === 403) {
        throw new ServiceUnavailableException(
          'Twitch API authentication failed. Check TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in .env.',
        );
      }
      if (statusCode === 429) {
        throw new ServiceUnavailableException('Twitch API rate limit exceeded. Try again later.');
      }

      const msg = error instanceof Error ? error.message : String(error);
      throw new ServiceUnavailableException(`Twitch API error: ${msg}`);
    }
  }

  async getTwitchUserStats(twitchUserId: string, streamerChannelId?: string): Promise<TwitchUserStats> {
    const cacheKey = `twitch:stats:${twitchUserId}:${streamerChannelId ?? 'global'}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as TwitchUserStats;
      } catch {
        // ignore broken cache
      }
    }

    let twitchUser: HelixUserSummary | null = null;
    const appAccessToken = await this.getAppAccessToken();

    // Пытаемся получить базу пользователя через GQL (быстрее и без токена)
    const gqlUser = await this.twitchGraphqlService.getUserById(twitchUserId);
    if (gqlUser) {
      twitchUser = {
        id: gqlUser.id,
        login: gqlUser.login,
        display_name: gqlUser.displayName,
        profile_image_url: gqlUser.profileImageURL,
        created_at: gqlUser.createdAt,
        followersCount: gqlUser.followersCount,
        followingCount: gqlUser.followingCount,
      };
    } else if (appAccessToken) {
      // Фолбэк на Helix если есть токен
      twitchUser = await this.twitchService.getUserById(twitchUserId, appAccessToken);
    }

    if (!twitchUser) {
      throw new NotFoundException(`Twitch user with ID "${twitchUserId}" not found`);
    }

    const created_at = (twitchUser as { created_at?: string }).created_at;
    const accountAge = created_at ? this.calculateAccountAge(created_at) : 0;
    let followage: number | undefined;
    let followedAt: string | undefined;
    if (streamerChannelId) {
      const streamer = await this.prisma.streamer.findUnique({
        where: { twitchChannelId: streamerChannelId },
        select: { accessToken: true },
      });
      if (streamer?.accessToken) {
        const plainToken = this.cryptoService.decrypt(streamer.accessToken);
        const followStatus = await this.twitchService.getFollowStatus(
          twitchUserId,
          streamerChannelId,
          plainToken,
        );
        if (followStatus) {
          followage = this.calculateDaysSince(followStatus.followDate);
          followedAt = followStatus.followDate.toISOString();
        }
      }
    }

    const user = await this.prisma.user.findUnique({
      where: { twitchUserId },
      include: {
        winners: {
          where: {
            status: 'WON',
          },
          include: {
            giveaway: {
              select: {
                id: true,
                title: true,
              },
            },
            streamer: {
              select: {
                twitchChannelName: true,
              },
            },
          },
          orderBy: {
            wonAt: 'desc',
          },
        },
        participants: true,
      },
    });

    const winsHistory = user?.winners.map((winner) => ({
      giveawayId: winner.giveaway.id,
      giveawayTitle: winner.giveaway.title,
      streamerName: winner.streamer.twitchChannelName,
      wonAt: winner.wonAt,
    }));

    const participationCount = user?.participants.length || 0;
    const winCount = user?.winners.length || 0;
    let messageCount = 0;
    if (user) {
      if (streamerChannelId) {
        messageCount = await this.prisma.chatMessage.count({
          where: {
            userId: user.id,
            channelId: streamerChannelId,
          },
        });
      } else {
        messageCount = await this.prisma.chatMessage.count({
          where: { userId: user.id },
        });
      }
    }
    const winFrequency = participationCount > 0 ? winCount / participationCount : 0;

    let badges: TwitchGqlBadge[] = [];
    if (streamerChannelId) {
      const streamer = await this.prisma.streamer.findUnique({
        where: { twitchChannelId: streamerChannelId },
        select: { twitchUsername: true },
      });
      if (streamer) {
        // Используем ID пользователя вместо логина для большей надежности в GQL
        badges = await this.twitchGraphqlService.getUserBadges(twitchUser.id, streamer.twitchUsername);
      }
    }

    const result: TwitchUserStats = {
      id: twitchUser.id,
      username: twitchUser.login,
      displayName: twitchUser.display_name,
      avatar: twitchUser.profile_image_url,
      accountAgeDays: accountAge,
      followingCount: twitchUser.followingCount,
      followersCount: twitchUser.followersCount,
      ...(created_at && { createdAt: new Date(created_at) }),
      followage,
      followedAt,
      winsHistory,
      winFrequency,
      participationCount,
      winCount,
      messageCount,
      badges: badges || [],
    };
    await this.redisService.set(cacheKey, JSON.stringify(result), STATS_CACHE_TTL_SEC);
    return result;
  }

  async searchTwitchUsers(query: string): Promise<TwitchChannelSearchHit[]> {
    const appAccessToken = await this.getAppAccessToken();
    if (!appAccessToken) return [];
    return this.twitchService.searchUsers(query, appAccessToken);
  }
  async getStreamerLiveStatus(channelId: string): Promise<{
    live: boolean;
    title?: string;
    viewerCount?: number;
    gameName?: string;
    startedAt?: string;
  }> {
    const appAccessToken = await this.getAppAccessToken();
    if (!appAccessToken) {
      return { live: false };
    }
    const stream = await this.twitchService.getStreamByUserId(channelId, appAccessToken);
    if (!stream) {
      return { live: false };
    }
    return {
      live: true,
      title: stream.title,
      viewerCount: stream.viewer_count,
      gameName: stream.game_name,
      startedAt: stream.started_at,
    };
  }

  async getActiveGiveaways() {
    return this.prisma.giveaway.findMany({
      where: {
        status: 'ACTIVE',
      },
      include: {
        streamer: {
          select: {
            id: true,
            twitchChannelName: true,
            twitchUsername: true,
            twitchAvatar: true,
          },
        },
        rules: true,
        _count: {
          select: {
            participants: true,
            winners: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  async getTwitchUserFollows(username: string, limit = 100) {
    const cacheKey = `twitch:follows:${username}:${limit}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        // ignore
      }
    }

    const follows = await this.twitchGraphqlService.getUserFollowsByLogin(username, limit);
    if (!follows) {
      throw new NotFoundException(`Follows for user "${username}" not found or failed to fetch`);
    }

    // Кэшируем на 5 минут, так как список подписок меняется редко
    await this.redisService.set(cacheKey, JSON.stringify(follows), 300);
    return follows;
  }

  async getGlobalStats() {
    const cacheKey = 'public:global_stats';
    const cached = await this.redisService.getClient().get(cacheKey);
    if (cached) return JSON.parse(cached);

    const adminIds = (process.env.ADMIN_TWITCH_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const [usersCount, giveawaysCount, streamersCount] = await Promise.all([
      this.prisma.user.count({ where: adminIds.length ? { twitchUserId: { notIn: adminIds } } : undefined }),
      this.prisma.giveaway.count(),
      this.prisma.streamer.count({ where: adminIds.length ? { twitchChannelId: { notIn: adminIds } } : undefined }),
    ]);

    const result = { usersCount, giveawaysCount, streamersCount };
    await this.redisService.set(cacheKey, JSON.stringify(result), 60);
    return result;
  }

  private async getAppAccessToken(): Promise<string | null> {
    return this.twitchService.getAppAccessToken();
  }

  private calculateAccountAge(createdAt: string): number {
    const createdDate = new Date(createdAt);
    const now = new Date();
    const diffTime = Math.abs(now.getTime() - createdDate.getTime());
    return Math.floor(diffTime / (1000 * 60 * 60 * 24));
  }

  private calculateDaysSince(date: Date): number {
    const now = new Date();
    const diffTime = Math.abs(now.getTime() - date.getTime());
    return Math.floor(diffTime / (1000 * 60 * 60 * 24));
  }
}
