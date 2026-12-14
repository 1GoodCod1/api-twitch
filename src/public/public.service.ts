import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { TwitchService, type HelixUserSummary } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import type { TwitchChannelSearchHit } from '../websocket/websocket-events.types.js';

const STATS_CACHE_TTL_SEC = 120;
const FOLLOWS_CACHE_TTL_SEC = 24 * 60 * 60; // 24 hours — follows change rarely and can be force-refreshed
const USER_BY_LOGIN_CACHE_TTL_SEC = 3600; // 1 hour — channel id/login rarely changes
const AVATAR_CACHE_TTL_SEC = 24 * 60 * 60; // аватарки для анимаций розыгрыша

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
  private readonly logger = new Logger(PublicService.name);
  constructor(
    private prisma: PrismaService,
    private redisService: RedisService,
    private twitchService: TwitchService,
    private cryptoService: CryptoService,
  ) {}

  /** Значки чата Twitch с кэшем на 6 часов. */
  async getChatBadges(channelId?: string): Promise<Record<string, string>> {
    const key = `twitch:badges:${channelId ?? 'global'}`;
    const cached = await this.redisService.get(key);
    if (cached) {
      try {
        return JSON.parse(cached) as Record<string, string>;
      } catch {
        /* ignore */
      }
    }
    const map = await this.twitchService.getChatBadges(channelId);
    if (Object.keys(map).length > 0)
      await this.redisService.set(key, JSON.stringify(map), 6 * 60 * 60);
    return map;
  }

  /** Аватарки по логинам с кэшем в Redis на сутки; пустая строка в кэше — «нет такого пользователя». */
  async getAvatarsByLogins(logins: string[]): Promise<Record<string, string>> {
    const unique = [
      ...new Set(logins.map((l) => l.replace(/^@/, '').trim().toLowerCase()).filter(Boolean)),
    ].slice(0, 100);
    const result: Record<string, string> = {};
    const missing: string[] = [];
    for (const login of unique) {
      const cached = await this.redisService.get(`twitch:avatar:login:${login}`);
      if (cached === null || cached === undefined) missing.push(login);
      else if (cached) result[login] = cached;
    }
    if (missing.length > 0) {
      const fetched = await this.twitchService.getAvatarsByLogins(missing);
      for (const login of missing) {
        const url = fetched[login] ?? '';
        await this.redisService.set(`twitch:avatar:login:${login}`, url, AVATAR_CACHE_TTL_SEC);
        if (url) result[login] = url;
      }
    }
    return result;
  }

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

  async getTwitchUserStats(
    twitchUserId: string,
    streamerChannelId?: string,
  ): Promise<TwitchUserStats> {
    const cacheKey = `twitch:stats:${twitchUserId}:${streamerChannelId ?? 'global'}`;
    const versionKey = `twitch:stats-ver:${twitchUserId}`;
    const versionAtStart = (await this.redisService.get(versionKey)) ?? '0';
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as TwitchUserStats;
      } catch {
        /* ignore */
      }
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
        } catch {
          /* ignore */
        }
      } else if (user.accessToken) {
        try {
          const plainToken = this.cryptoService.decrypt(user.accessToken);
          const follows = await this.twitchService.getFollowedChannels(twitchUserId, plainToken);
          followingCount = follows.length;
        } catch {
          /* token expired or no scope — skip */
        }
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
  /**
   * Обновляет токен пользователя или стримера через refresh_token и сохраняет новые токены в базу данных.
   */
  private async refreshUserTwitchToken(
    entityType: 'user' | 'streamer',
    entityId: string,
    encRefreshToken: string,
  ): Promise<string> {
    let plainRt: string;
    try {
      plainRt = this.cryptoService.decrypt(encRefreshToken);
    } catch {
      throw new ServiceUnavailableException('Could not decrypt refresh token. Please re-login.');
    }

    const refreshed = await this.twitchService.refreshUserToken(plainRt);
    if (!refreshed) {
      throw new ServiceUnavailableException('Twitch session expired. Please re-login.');
    }

    const newEncAt = this.cryptoService.encrypt(refreshed.accessToken);
    const newEncRt = this.cryptoService.encrypt(refreshed.refreshToken);
    const newExpiresAt = new Date(Date.now() + refreshed.expiresIn * 1000);

    if (entityType === 'user') {
      await this.prisma.user.update({
        where: { id: entityId },
        data: {
          accessToken: newEncAt,
          refreshToken: newEncRt,
          tokenExpiresAt: newExpiresAt,
        },
      });
    } else {
      await this.prisma.streamer.update({
        where: { id: entityId },
        data: {
          accessToken: newEncAt,
          refreshToken: newEncRt,
          tokenExpiresAt: newExpiresAt,
        },
      });
    }

    this.logger.log(`Successfully refreshed Twitch OAuth token for ${entityType} ${entityId}`);
    return refreshed.accessToken;
  }

  /**
   * Получает действующий расшифрованный access_token для пользователя Twitch (зрителя или стримера).
   * Автоматически обновляет его при приближении окончания срока действия.
   */
  async getValidTwitchUserAccessToken(twitchUserId: string): Promise<{
    token: string;
    entityType: 'user' | 'streamer';
    entityId: string;
    encRefreshToken: string | null;
  }> {
    const user = await this.prisma.user.findUnique({
      where: { twitchUserId },
      select: { id: true, accessToken: true, refreshToken: true, tokenExpiresAt: true },
    });

    let entityType: 'user' | 'streamer' = 'user';
    let entityId = user?.id;
    let encAccessToken = user?.accessToken;
    let encRefreshToken = user?.refreshToken ?? null;
    let expiresAt = user?.tokenExpiresAt;

    if (!encAccessToken) {
      const streamer = await this.prisma.streamer.findUnique({
        where: { twitchChannelId: twitchUserId },
        select: { id: true, accessToken: true, refreshToken: true, tokenExpiresAt: true },
      });
      if (streamer?.accessToken) {
        entityType = 'streamer';
        entityId = streamer.id;
        encAccessToken = streamer.accessToken;
        encRefreshToken = streamer.refreshToken ?? null;
        expiresAt = streamer.tokenExpiresAt;
      }
    }

    if (!encAccessToken || !entityId) {
      throw new ServiceUnavailableException(
        'Follow list is only available for users who have logged in with Twitch on this site.',
      );
    }

    const now = Date.now();
    const isExpiringSoon = expiresAt ? expiresAt.getTime() - now < 5 * 60 * 1000 : false;

    if (isExpiringSoon && encRefreshToken) {
      try {
        const refreshedToken = await this.refreshUserTwitchToken(
          entityType,
          entityId,
          encRefreshToken,
        );
        return { token: refreshedToken, entityType, entityId, encRefreshToken };
      } catch (err) {
        this.logger.warn(
          `Proactive token refresh failed for ${twitchUserId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    try {
      const plain = this.cryptoService.decrypt(encAccessToken);
      return { token: plain, entityType, entityId, encRefreshToken };
    } catch {
      throw new ServiceUnavailableException('Could not read user credentials. Please re-login.');
    }
  }

  /**
   * Фоновый асинхронный прогрев подписок пользователя сразу после входа.
   */
  async warmupUserFollows(twitchUserId: string): Promise<void> {
    try {
      await this.getTwitchUserFollows(twitchUserId, false);
    } catch (err) {
      this.logger.warn(
        `warmupUserFollows failed for ${twitchUserId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Получает список каналов, на которые подписан пользователь.
   * - Поддерживает кэш (24ч) в Redis для мгновенного ответа
   * - Поддерживает принудительное обновление force=true
   * - Автоматически обновляет истекшие токены Twitch OAuth
   * - При временном сбое внешнего API отдает кэш (если есть) вместо падения
   */
  async getTwitchUserFollows(twitchUserId: string, force = false) {
    const cacheKey = `twitch:follows:${twitchUserId}`;

    if (!force) {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) {
            return parsed;
          }
        } catch {
          /* ignore */
        }
      }
    }

    const authData = await this.getValidTwitchUserAccessToken(twitchUserId);
    let follows: {
      channelId: string;
      channelLogin: string;
      channelName: string;
      followedAt: string;
    }[];

    try {
      follows = await this.twitchService.getFollowedChannels(twitchUserId, authData.token);
    } catch (firstErr) {
      this.logger.warn(
        `Twitch getFollowedChannels failed for ${twitchUserId}: ${firstErr instanceof Error ? firstErr.message : String(firstErr)}`,
      );

      if (authData.encRefreshToken) {
        try {
          const freshToken = await this.refreshUserTwitchToken(
            authData.entityType,
            authData.entityId,
            authData.encRefreshToken,
          );
          authData.token = freshToken;
          follows = await this.twitchService.getFollowedChannels(twitchUserId, freshToken);
        } catch (refreshErr) {
          this.logger.error(
            `Token refresh and retry failed for ${twitchUserId}: ${refreshErr instanceof Error ? refreshErr.message : String(refreshErr)}`,
          );

          const fallback = await this.redisService.get(cacheKey);
          if (fallback) {
            try {
              const parsed = JSON.parse(fallback);
              if (Array.isArray(parsed) && parsed.length > 0) return parsed;
            } catch {
              /* ignore */
            }
          }
          throw refreshErr;
        }
      } else {
        const fallback = await this.redisService.get(cacheKey);
        if (fallback) {
          try {
            const parsed = JSON.parse(fallback);
            if (Array.isArray(parsed) && parsed.length > 0) return parsed;
          } catch {
            /* ignore */
          }
        }
        throw firstErr;
      }
    }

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

  async getStreamersLiveStatus(channelIds: string[]): Promise<
    Record<
      string,
      {
        live: boolean;
        title?: string;
        viewerCount?: number;
        gameName?: string;
        startedAt?: string;
      }
    >
  > {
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
