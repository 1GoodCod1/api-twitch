import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { TwitchService, type HelixUserSummary } from '../twitch/twitch.service';
import { CryptoService } from '../common/crypto/crypto.service';
import type { TwitchChannelSearchHit } from '../websocket/websocket-events.types';

const STATS_CACHE_TTL_SEC = 120; // 2 min — ответ «мигом» при повторном открытии модалки

export interface TwitchUserStats {
  id: string;
  username: string;
  displayName: string;
  avatar?: string;
  accountAgeDays: number;
  /** Дата создания аккаунта Twitch (до минут), для отображения «Аккаунт создан X г Y мес Z д … мин» */
  createdAt?: Date;
  followage?: number;
  /** Дата подписки на канал (ISO), для отображения "отслеживает X г Y мес ... мин" */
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
}

@Injectable()
export class PublicService {
  constructor(
    private prisma: PrismaService,
    private redisService: RedisService,
    private twitchService: TwitchService,
    private cryptoService: CryptoService,
  ) {}

  async findTwitchUserByUsername(username: string): Promise<HelixUserSummary> {
    try {
      const appAccessToken = await this.getAppAccessToken();
      if (!appAccessToken) {
        throw new NotFoundException(
          'Twitch app token not available. Check TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in backend/.env. ' +
          'Get credentials at: https://dev.twitch.tv/console/apps'
        );
      }
      const twitchUser = await this.twitchService.getUserByUsername(username, appAccessToken);
      
      if (!twitchUser) {
        throw new NotFoundException(`Twitch user with username "${username}" not found`);
      }

      return twitchUser;
    } catch (error: unknown) {
      if (error instanceof NotFoundException) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      const status =
        error && typeof error === 'object' && 'response' in error
          ? (error as { response?: { status?: number; data?: { message?: string } } }).response?.status
          : undefined;
      const dataMsg =
        error && typeof error === 'object' && 'response' in error
          ? (error as { response?: { data?: { message?: string } } }).response?.data?.message
          : undefined;
      if (status === 401 || msg.includes('401')) {
        throw new NotFoundException(
          'Twitch API authentication failed. Check TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in backend/.env. ' +
          'Get credentials at: https://dev.twitch.tv/console/apps'
        );
      }
      throw new NotFoundException(`Failed to find Twitch user: ${msg || dataMsg || 'Unknown error'}`);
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

    const appAccessToken = await this.getAppAccessToken();
    if (!appAccessToken) {
      throw new ServiceUnavailableException(
        'Twitch app token not available. Set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in backend/.env (https://dev.twitch.tv/console/apps).'
      );
    }

    const twitchUser = await this.twitchService.getUserById(twitchUserId, appAccessToken);
    if (!twitchUser) {
      throw new NotFoundException(`Twitch user with ID "${twitchUserId}" not found`);
    }

    const created_at = (twitchUser as { created_at?: string }).created_at;
    const accountAge = created_at ? this.calculateAccountAge(created_at) : 0;

    // Follow status требует user token стримера и scope moderator:read:followers (app token не подходит)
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

    // Сообщений в чате этого стримера за всё время (по записям бота)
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

    const result: TwitchUserStats = {
      id: twitchUser.id,
      username: twitchUser.login,
      displayName: twitchUser.display_name,
      avatar: twitchUser.profile_image_url,
      accountAgeDays: accountAge,
      ...(created_at && { createdAt: new Date(created_at) }),
      followage,
      followedAt,
      winsHistory,
      winFrequency,
      participationCount,
      winCount,
      messageCount,
    };
    await this.redisService.set(cacheKey, JSON.stringify(result), STATS_CACHE_TTL_SEC);
    return result;
  }

  async searchTwitchUsers(query: string): Promise<TwitchChannelSearchHit[]> {
    const appAccessToken = await this.getAppAccessToken();
    if (!appAccessToken) return [];
    return this.twitchService.searchUsers(query, appAccessToken);
  }

  /** Статус стрима: онлайн/офлайн по channelId (Twitch user id стримера). */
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
