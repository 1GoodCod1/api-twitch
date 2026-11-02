import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { TwitchService, type HelixUserSummary } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import type { TwitchChannelSearchHit } from '../websocket/websocket-events.types.js';

const STATS_CACHE_TTL_SEC = 120;
const FOLLOWS_CACHE_TTL_SEC = 300; // 5 min — follows list changes rarely
const USER_BY_LOGIN_CACHE_TTL_SEC = 3600; // 1 hour — channel id/login rarely changes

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
  giveawayEvents?: Array<{
    giveawayId: string;
    giveawayTitle: string;
    streamerName: string;
    wonAt: Date;
    status: 'WON' | 'REROLLED' | 'BLOCKED';
    rerollReason: 'COOLDOWN' | 'TWINK' | 'NO_RESPONSE' | 'SUSPICIOUS' | null;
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
    const normalized = username.replace(/^@/, '').trim().toLowerCase();
    const cacheKey = `twitch:user:login:${normalized}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as HelixUserSummary;
      } catch {
        /* ignore */
      }
    }

    const appAccessToken = await this.getAppAccessToken();
    if (!appAccessToken) {
      throw new ServiceUnavailableException(
        'Twitch API not configured. Check TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET in .env.',
      );
    }

    const user = await this.twitchService.getUserByUsername(normalized, appAccessToken);
    if (!user) throw new NotFoundException(`Twitch user "${username}" not found`);
    await this.redisService.set(cacheKey, JSON.stringify(user), USER_BY_LOGIN_CACHE_TTL_SEC);
    return user;
  }

  async getTwitchUserStats(twitchUserId: string, streamerChannelId?: string): Promise<TwitchUserStats> {
    const cacheKey = `twitch:stats:${twitchUserId}:${streamerChannelId ?? 'global'}`;
    const versionKey = `twitch:stats-ver:${twitchUserId}`;
    const versionAtStart = (await this.redisService.get(versionKey)) ?? '0';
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

    const giveawayEvents = user?.winners.map((w) => ({
      giveawayId: w.giveaway.id,
      giveawayTitle: w.giveaway.title,
      streamerName: w.streamer.twitchChannelName,
      wonAt: w.wonAt,
      status: w.status,
      rerollReason: w.rerollReason,
    }));
    const winsHistory = giveawayEvents
      ?.filter((w) => w.status === 'WON')
      .map((w) => ({
        giveawayId: w.giveawayId,
        giveawayTitle: w.giveawayTitle,
        streamerName: w.streamerName,
        wonAt: w.wonAt,
      }));

    const fairnessEntries =
      typeof this.prisma.fairnessEntry?.findMany === 'function'
        ? await this.prisma.fairnessEntry
            .findMany({
              where: { twitchUserId },
              select: { giveawayId: true },
            })
            .catch(() => [] as Array<{ giveawayId: string }>)
        : [];
    const participationCount = new Set([
      ...(user?.participants.map((p) => p.giveawayId) ?? []),
      ...fairnessEntries.map((f) => f.giveawayId),
    ]).size;
    const winCount = winsHistory?.length ?? 0;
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
      giveawayEvents,
      winFrequency,
      participationCount,
      winCount,
      messageCount,
    };

    const versionNow = (await this.redisService.get(versionKey)) ?? '0';
    if (versionNow === versionAtStart) {
      await this.redisService.set(cacheKey, JSON.stringify(result), STATS_CACHE_TTL_SEC);
    }
    return result;
  }
  async getTwitchUserFollows(twitchUserId: string) {
    const cacheKey = `twitch:follows:${twitchUserId}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && (parsed.length === 0 || (parsed[0] && typeof parsed[0].avatarUrl === 'string' && parsed[0].avatarUrl.length > 0))) {
          return parsed;
        }
      } catch { /* ignore */ }
    }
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
        avatarUrl: avatarMap.get(f.channelId) || undefined,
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
    const stream = await this.twitchService.getStreamByUserId(channelId);
    if (!stream) return { live: false };
    return {
      live: true,
      title: stream.title,
      viewerCount: stream.viewer_count,
      gameName: stream.game_name,
      startedAt: stream.started_at,
    };
  }

  async getStreamersLiveStatus(channelIds: string[]): Promise<Record<string, {
    live: boolean;
    title?: string;
    viewerCount?: number;
    gameName?: string;
    startedAt?: string;
  }>> {
    return this.twitchService.getStreamsByUserIds(channelIds);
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
