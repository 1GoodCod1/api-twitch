import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { TwitchService, type HelixUserSummary } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import type { TwitchChannelSearchHit } from '../websocket/websocket-events.types.js';

const STATS_CACHE_TTL_SEC = 120;
const FOLLOWS_CACHE_TTL_SEC = 300; // 5 min — follows list changes rarely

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
    const appAccessToken = await this.getAppAccessToken();
    if (!appAccessToken) {
      throw new ServiceUnavailableException(
        'Twitch API not configured. Check TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET in .env.',
      );
    }

    const user = await this.twitchService.getUserByUsername(username, appAccessToken);
    if (!user) throw new NotFoundException(`Twitch user "${username}" not found`);
    return user;
  }

  async getTwitchUserStats(twitchUserId: string, streamerChannelId?: string): Promise<TwitchUserStats> {
    const cacheKey = `twitch:stats:${twitchUserId}:${streamerChannelId ?? 'global'}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      try { return JSON.parse(cached) as TwitchUserStats; } catch { /* ignore */ }
    }

    const appAccessToken = await this.getAppAccessToken();
    const twitchUser: HelixUserSummary | null = appAccessToken
      ? await this.twitchService.getUserById(twitchUserId, appAccessToken)
      : null;

    if (!twitchUser) throw new NotFoundException(`Twitch user "${twitchUserId}" not found`);

    const created_at = twitchUser.created_at;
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

    const [user, followersCount] = await Promise.all([
      this.prisma.user.findUnique({
        where: { twitchUserId },
        include: {
          winners: {
            where: { status: 'WON' },
            include: {
              giveaway: { select: { id: true, title: true } },
              streamer: { select: { twitchChannelName: true } },
            },
            orderBy: { wonAt: 'desc' },
          },
          participants: true,
        },
      }),
      this.twitchService.getChannelFollowersCount(twitchUserId),
    ]);

    const winsHistory = user?.winners.map((w) => ({
      giveawayId: w.giveaway.id,
      giveawayTitle: w.giveaway.title,
      streamerName: w.streamer.twitchChannelName,
      wonAt: w.wonAt,
    }));

    const participationCount = user?.participants.length ?? 0;
    const winCount = user?.winners.length ?? 0;
    const winFrequency = participationCount > 0 ? winCount / participationCount : 0;

    let messageCount = 0;
    if (user) {
      messageCount = await this.prisma.chatMessage.count({
        where: streamerChannelId
          ? { userId: user.id, channelId: streamerChannelId }
          : { userId: user.id },
      });
    }

    // followingCount: try cache first, then fetch live if user has stored token (user:read:follows scope)
    let followingCount: number | undefined;
    if (user) {
      const followsCached = await this.redisService.get(`twitch:follows:${twitchUserId}`);
      if (followsCached) {
        try {
          const arr = JSON.parse(followsCached) as unknown[];
          followingCount = arr.length;
        } catch { /* ignore */ }
      } else if (user.accessToken) {
        try {
          const plainToken = this.cryptoService.decrypt(user.accessToken);
          const follows = await this.twitchService.getFollowedChannels(twitchUserId, plainToken);
          followingCount = follows.length;
          void this.redisService.set(
            `twitch:follows:${twitchUserId}`,
            JSON.stringify(follows),
            FOLLOWS_CACHE_TTL_SEC,
          );
        } catch { /* token expired or no scope — skip */ }
      }
    }

    const result: TwitchUserStats = {
      id: twitchUser.id,
      username: twitchUser.login,
      displayName: twitchUser.display_name,
      avatar: twitchUser.profile_image_url,
      accountAgeDays: accountAge,
      followersCount,
      followingCount,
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

  /**
   * Returns the list of channels a registered user follows.
   * Requires the user to have logged in with Twitch OAuth (user:read:follows scope).
   * Uses Helix GET /channels/followed — official, ToS-compliant.
   * Results cached in Redis for 5 minutes per userId.
   */
  async getTwitchUserFollows(twitchUserId: string) {
    const cacheKey = `twitch:follows:${twitchUserId}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      try { return JSON.parse(cached); } catch { /* ignore */ }
    }

    // Find user's own stored access token (requires user:read:follows scope)
    const user = await this.prisma.user.findUnique({
      where: { twitchUserId },
      select: { accessToken: true },
    });

    if (!user?.accessToken) {
      throw new ServiceUnavailableException(
        'Follow list is only available for users who have logged in with Twitch on this site.',
      );
    }

    let plainToken: string;
    try {
      plainToken = this.cryptoService.decrypt(user.accessToken);
    } catch {
      throw new ServiceUnavailableException('Could not read user credentials. Please re-login.');
    }

    const follows = await this.twitchService.getFollowedChannels(twitchUserId, plainToken);

    // Enrich with avatars via Helix /users batch — official, ToS-safe
    const appToken = await this.getAppAccessToken();
    if (appToken && follows.length > 0) {
      const ids = follows.map((f) => f.channelId);
      const avatarMap = await this.twitchService.getUserAvatarsBatch(ids, appToken);
      const enriched = follows.map((f) => ({
        ...f,
        avatarUrl: avatarMap.get(f.channelId),
      }));
      await this.redisService.set(cacheKey, JSON.stringify(enriched), FOLLOWS_CACHE_TTL_SEC);
      return enriched;
    }

    await this.redisService.set(cacheKey, JSON.stringify(follows), FOLLOWS_CACHE_TTL_SEC);
    return follows;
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
    if (!appAccessToken) return { live: false };
    const stream = await this.twitchService.getStreamByUserId(channelId, appAccessToken);
    if (!stream) return { live: false };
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
      where: { status: 'ACTIVE' },
      include: {
        streamer: {
          select: { id: true, twitchChannelName: true, twitchUsername: true, twitchAvatar: true },
        },
        rules: true,
        _count: { select: { participants: true, winners: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getGlobalStats() {
    const [usersCount, giveawaysCount, streamersCount, entriesCount] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.giveaway.count(),
      this.prisma.streamer.count(),
      this.prisma.participant.count(),
    ]);
    return { usersCount, giveawaysCount, streamersCount, entriesCount };
  }

  private async getAppAccessToken(): Promise<string | null> {
    return this.twitchService.getAppAccessToken();
  }

  private calculateAccountAge(createdAt: string): number {
    return Math.floor((Date.now() - new Date(createdAt).getTime()) / (1000 * 60 * 60 * 24));
  }

  private calculateDaysSince(date: Date): number {
    return Math.floor((Date.now() - date.getTime()) / (1000 * 60 * 60 * 24));
  }
}
