import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiClient } from '@twurple/api';
import { AppTokenAuthProvider, AccessToken, type AuthProvider } from '@twurple/auth';
import type { TwitchChannelSearchHit } from '../websocket/websocket-events.types.js';

const USER_BY_ID_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min — снижаем 429 от Twitch при повторных запросах статов
/** Helix — до ста user_id за один запрос */
const HELIX_BATCH_USER_IDS = 100;
/** Кэш доказательств «ещё стримит» без Affiliate — не бить Twitch на каждом JwtStrategy вызове */
const NON_AFFILIATE_BROADCAST_CACHE_MS = 120_000;
/** Упрощённый снимок пользователя Helix (кэш и публичные методы). */
export interface HelixUserSummary {
  id: string;
  login: string;
  display_name: string;
  profile_image_url?: string;
  created_at?: string;
}

@Injectable()
export class TwitchService implements OnModuleInit {
  private readonly logger = new Logger(TwitchService.name);
  private apiClient: ApiClient | undefined;
  private appAuthProvider: AppTokenAuthProvider | undefined;
  /** Кэш getUserById по userId, чтобы не дергать Twitch при каждой загрузке статов победителя */
  private userByIdCache = new Map<string, { user: HelixUserSummary; expiresAt: number }>();
  /** Кэш: эфир / VOD / клип без Affiliate для JwtStrategy и OAuth */
  private nonAffiliateBroadcastCache = new Map<string, { value: boolean; expiresAt: number }>();

  constructor(private configService: ConfigService) {}

  private parseNonAffiliateBroadcastLookbackDays(): number | null {
    const raw = this.configService.get<string>('STREAMER_NON_AFFILIATE_BROADCAST_LOOKBACK_DAYS');
    if (raw == null || `${raw}`.trim() === '') return null;
    const n = parseInt(String(raw).trim(), 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n;
  }

  /**
   * Пустой `broadcaster_type`: допуск «стримера без Affiliate», если включён
   * `STREAMER_NON_AFFILIATE_BROADCAST_LOOKBACK_DAYS`. Достаточно **любого одного** признака:
   * сейчас идёт эфир, есть свежий архивный VOD (≤ N дней) или есть клип в том же окне дат (Helix app token).
   */
  async isNonAffiliateAllowedByBroadcastActivity(twitchBroadcasterUserId: string): Promise<boolean> {
    const days = this.parseNonAffiliateBroadcastLookbackDays();
    if (days == null) return false;

    const id = twitchBroadcasterUserId.trim();
    if (!id || !this.apiClient) return false;

    const now = Date.now();
    const hit = this.nonAffiliateBroadcastCache.get(id);
    if (hit && hit.expiresAt > now) return hit.value;

    const cutoffMs = now - days * 86_400_000;
    let value = false;

    const recentArchiveVod = async (): Promise<boolean> => {
      try {
        const { data } = await this.apiClient!.videos.getVideosByUser(id, { type: 'archive', limit: 1 });
        const v = data[0];
        if (!v) return false;
        return Math.max(v.publishDate.getTime(), v.creationDate.getTime()) >= cutoffMs;
      } catch {
        return false;
      }
    };

    const recentClip = async (): Promise<boolean> => {
      try {
        const startIso = new Date(cutoffMs).toISOString();
        const endIso = new Date(now).toISOString();
        const { data } = await this.apiClient!.clips.getClipsForBroadcaster(id, {
          limit: 1,
          startDate: startIso,
          endDate: endIso,
        });
        return data.length > 0;
      } catch {
        return false;
      }
    };

    try {
      const stream = await this.apiClient.streams.getStreamByUserId(id);
      if (stream != null) {
        value = true;
      } else {
        // офлайн: достаточно VOD или клипа (не оба); эфир выше уже дал допуск
        const [vodOk, clipOk] = await Promise.all([recentArchiveVod(), recentClip()]);
        value = vodOk || clipOk;
      }
    } catch (err) {
      this.logger.debug(
        `nonAffiliate broadcast/clips evidence failed for ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      value = false;
    }

    this.nonAffiliateBroadcastCache.set(id, {
      value,
      expiresAt: now + NON_AFFILIATE_BROADCAST_CACHE_MS,
    });
    return value;
  }

  async onModuleInit() {
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
    const clientSecret = this.configService.get<string>('TWITCH_CLIENT_SECRET');

    if (!clientId || !clientSecret || clientId === 'your-twitch-client-id-here') {
      this.logger.warn('Twitch API credentials not configured. Some features will be disabled.');
      return;
    }

    this.appAuthProvider = new AppTokenAuthProvider(clientId, clientSecret);
    this.apiClient = new ApiClient({ authProvider: this.appAuthProvider });

    this.logger.log('Twitch API Client initialized with @twurple');
  }

  /**
   * Создать ApiClient с пользовательским access token
   */
  private createUserApiClient(accessToken: string): ApiClient {
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
    
    // Создаем StaticAuthProvider для пользовательского токена
    const authProvider = {
      clientId,
      getAccessTokenForUser: async () => {
        return {
          accessToken,
          refreshToken: null,
          expiresIn: null,
          obtainmentTimestamp: Date.now(),
          scope: [],
        } as AccessToken;
      },
      getAccessTokenForIntent: async () => {
        return {
          accessToken,
          refreshToken: null,
          expiresIn: null,
          obtainmentTimestamp: Date.now(),
          scope: [],
        } as AccessToken;
      },
      clientSecret: undefined,
      refreshAccessTokenForIntent: async () => {
        return {
          accessToken,
          refreshToken: null,
          expiresIn: null,
          obtainmentTimestamp: Date.now(),
          scope: [],
        } as AccessToken;
      },
      refreshAccessTokenForUser: async () => {
        return {
          accessToken,
          refreshToken: null,
          expiresIn: null,
          obtainmentTimestamp: Date.now(),
          scope: [],
        } as AccessToken;
      },
      getAnyAccessToken: async () => {
        return {
          accessToken,
          refreshToken: null,
          expiresIn: null,
          obtainmentTimestamp: Date.now(),
          scope: [],
        } as AccessToken;
      },
    };

    return new ApiClient({ authProvider: authProvider as unknown as AuthProvider });
  }

  /**
   * Получить App Access Token (для обратной совместимости).
   * Возвращает null, если в .env не заданы TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET или запрос к Twitch не удался.
   */
  async getAppAccessToken(): Promise<string | null> {
    if (!this.appAuthProvider) return null;
    try {
      const token = await this.appAuthProvider.getAppAccessToken();
      return token.accessToken;
    } catch (err) {
      this.logger.warn(
        'Twitch app token request failed. Check TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in backend/.env. ' +
          (err instanceof Error ? err.message : String(err))
      );
      return null;
    }
  }

  /** Профиль пользователя по его access token (для OAuth callback). */
  async getCurrentUser(accessToken: string): Promise<{
    id: string;
    login: string;
    display_name: string;
    email?: string;
    profile_image_url?: string;
    broadcaster_type: '' | 'affiliate' | 'partner';
  } | null> {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const user = await userClient.users.getAuthenticatedUser(accessToken);
      
      if (!user) return null;

      const id = user.id != null && `${user.id}`.trim() !== '' ? String(user.id) : '';
      if (!id) {
        this.logger.error('getAuthenticatedUser: Twitch user has no id');
        return null;
      }
      
      return {
        id,
        login: user.name,
        display_name: user.displayName,
        email: undefined, // Email не доступен через HelixUser, получается через OAuth
        profile_image_url: user.profilePictureUrl,
        broadcaster_type: user.broadcasterType,
      };
    } catch (error) {
      this.logger.error('Error fetching current user:', error);
      return null;
    }
  }

  async getChannelInfo(channelId: string, accessToken: string) {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const user = await userClient.users.getUserById(channelId);
      
      if (!user) return null;

      const id = user.id != null && `${user.id}`.trim() !== '' ? String(user.id) : '';
      if (!id) return null;
      
      return {
        id,
        login: user.name,
        display_name: user.displayName,
        email: undefined, // Email доступен только через OAuth, не через getUserById
        profile_image_url: user.profilePictureUrl,
      };
    } catch {
      return null;
    }
  }

  async getUserById(userId: string, accessToken: string) {
    const cached = this.userByIdCache.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.user;
    if (!accessToken && !this.apiClient) return null;
    try {
      const userClient = accessToken ? this.createUserApiClient(accessToken) : this.apiClient;
      if (!userClient) return null;
      const user = await userClient.users.getUserById(userId);
      
      if (!user) return null;
      
      const userData = {
        id: user.id,
        login: user.name,
        display_name: user.displayName,
        profile_image_url: user.profilePictureUrl,
        created_at: user.creationDate instanceof Date ? user.creationDate.toISOString() : new Date(user.creationDate).toISOString(),
      };
      
      this.userByIdCache.set(userId, {
        user: userData,
        expiresAt: Date.now() + USER_BY_ID_CACHE_TTL_MS,
      });
      
      return userData;
    } catch {
      return null;
    }
  }

  /** URL аватарки пользователя Twitch по id (через app token). Для подстановки в профили победителей. */
  async getProfileImageUrlByUserId(twitchUserId: string): Promise<string | null> {
    if (!this.apiClient) return null;
    try {
      const user = await this.apiClient.users.getUserById(twitchUserId);
      return user?.profilePictureUrl ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Helix broadcaster_type по user id (client credentials).
   * `null` — API не сконфигурирован, сетевая ошибка или пользователь не найден.
   */
  async getBroadcasterTypeByHelixUserId(userId: string): Promise<'' | 'affiliate' | 'partner' | null> {
    const id = userId.trim();
    if (!id || !this.apiClient) return null;
    try {
      const user = await this.apiClient.users.getUserById(id);
      if (!user) return null;
      return user.broadcasterType;
    } catch {
      return null;
    }
  }

  async getUserByUsername(username: string, accessToken: string = '') {
    if (!accessToken && !this.apiClient) return null;
    try {
      const client = accessToken ? this.createUserApiClient(accessToken) : this.apiClient;
      if (!client) return null;
      const user = await client.users.getUserByName(username);
      
      if (!user) return null;
      
      return {
        id: user.id,
        login: user.name,
        display_name: user.displayName,
        profile_image_url: user.profilePictureUrl,
      };
    } catch {
      return null;
    }
  }

  /**
   * Получить ApiClient для обратной совместимости (undefined, если Twitch не сконфигурирован).
   */
  getApiClient(): ApiClient | undefined {
    return this.apiClient;
  }

  async getFollowStatus(userId: string, channelId: string, accessToken: string) {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const follow = await userClient.channels.getChannelFollowers(channelId, userId);
      return follow.data?.[0] || null;
    } catch {
      return null;
    }
  }

  async getSubscriptionStatus(userId: string, channelId: string, accessToken: string) {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const sub = await userClient.subscriptions.getSubscriptionForUser(channelId, userId);
      return sub || null;
    } catch {
      return null;
    }
  }

  /**
   * Получить ВСЕ user-id подписчиков канала батчем (Helix пагинация 100/стр).
   * Один вызов раз в 10 мин дешевле, чем N per-user проверок на 50k+ зрителей.
   */
  async getChannelSubscriberIds(channelId: string, accessToken: string): Promise<string[]> {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const ids: string[] = [];
      const paginator = userClient.subscriptions.getSubscriptionsPaginated(channelId);
      for await (const sub of paginator) {
        ids.push(sub.userId);
      }
      return ids;
    } catch (error) {
      this.logger.warn(
        `Failed to fetch subscriber list for channel ${channelId}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
      return [];
    }
  }

  async getVipList(channelId: string, accessToken: string): Promise<string[]> {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const vips = await userClient.channels.getVips(channelId);
      return vips.data.map(vip => vip.id);
    } catch {
      return [];
    }
  }

  async getModerators(channelId: string, accessToken: string): Promise<string[]> {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const mods = await userClient.moderation.getModerators(channelId);
      return mods.data.map(mod => mod.userId);
    } catch {
      return [];
    }
  }

  async searchUsers(query: string, accessToken: string): Promise<TwitchChannelSearchHit[]> {
    if (!accessToken && !this.apiClient) return [];
    try {
      const userClient = accessToken ? this.createUserApiClient(accessToken) : this.apiClient;
      if (!userClient) return [];
      const results = await userClient.search.searchChannels(query, { limit: 20 });
      
      return results.data.map(channel => ({
        id: channel.id,
        broadcaster_login: channel.name,
        display_name: channel.displayName,
        thumbnail_url: channel.thumbnailUrl,
        is_live: channel.isLive,
        title: channel.displayName, // HelixChannelSearchResult не имеет title
        game_name: channel.gameName,
      }));
    } catch (error) {
      this.logger.error('Error searching users:', error);
      return [];
    }
  }

  private chunkUniqueUserIds(ids: string[], size: number): string[][] {
    const uniq = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    const buckets: string[][] = [];
    for (let i = 0; i < uniq.length; i += size) buckets.push(uniq.slice(i, i + size));
    return buckets;
  }

  /**
   * Аватары каналов и активные трансляции для UI карточек фоллов.
   * По умолчанию app token; при его отсутствии или ошибке запрос дополняется user token зрителя.
   */
  async getFollowedChannelCardData(
    broadcasterIds: string[],
    viewerAccessToken?: string,
  ): Promise<
    Map<
      string,
      {
        profileImageUrl: string;
        live: null | {
          viewerCount: number;
          title: string;
          startedAt: string;
          gameName?: string;
        };
      }
    >
  > {
    const map = new Map<
      string,
      {
        profileImageUrl: string;
        live: null | {
          viewerCount: number;
          title: string;
          startedAt: string;
          gameName?: string;
        };
      }
    >();

    const trimmedToken = viewerAccessToken?.trim() || '';

    /** App и при необходимости user — по очереди, пока Chunk не успешно прочитается из Helix. */
    const helixClients: ApiClient[] = [];
    if (this.apiClient) helixClients.push(this.apiClient);
    if (trimmedToken) {
      helixClients.push(this.createUserApiClient(trimmedToken));
    }
    if (helixClients.length === 0 || broadcasterIds.length === 0) return map;

    for (const part of this.chunkUniqueUserIds(broadcasterIds, HELIX_BATCH_USER_IDS)) {
      let loaded = false;
      for (const client of helixClients) {
        try {
          const users = await client.users.getUsersByIds(part);
          for (const u of users) {
            const pic = (u.profilePictureUrl || '').trim();
            const prev = map.get(u.id);
            map.set(u.id, {
              profileImageUrl: pic || prev?.profileImageUrl || '',
              live: prev?.live ?? null,
            });
          }
          loaded = true;
          break;
        } catch (err) {
          this.logger.warn(
            `getFollowedChannelCardData(users): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (!loaded) {
        this.logger.warn(`getFollowedChannelCardData(users): failed for chunk (${part.length} ids)`);
      }
    }

    for (const part of this.chunkUniqueUserIds(broadcasterIds, HELIX_BATCH_USER_IDS)) {
      let loadedStreams = false;
      for (const client of helixClients) {
        try {
          const streams = await client.streams.getStreamsByUserIds(part);
          for (const s of streams) {
            const uid = s.userId;
            const row = map.get(uid) ?? { profileImageUrl: '', live: null };
            row.live = {
              viewerCount: s.viewers,
              title: s.title ?? '',
              startedAt: s.startDate.toISOString(),
              gameName: (s.gameName || '').trim() || undefined,
            };
            map.set(uid, row);
          }
          loadedStreams = true;
          break;
        } catch (err) {
          this.logger.warn(
            `getFollowedChannelCardData(streams): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (!loadedStreams) {
        this.logger.warn(
          `getFollowedChannelCardData(streams): failed for chunk (${part.length} broadcaster ids)`,
        );
      }
    }

    return map;
  }

  /**
   * Сумма фолловеров канала (`total` в Helix `channels/followers`), если авторизация проходит (часто — только у модератора/вещателя).
   */
  async getChannelFollowerTotalsBestEffort(broadcasterIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const token = await this.getAppAccessToken();
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
    if (!token || !clientId || broadcasterIds.length === 0) return out;

    const baseRaw = this.configService.get<string>('TWITCH_API_BASE_URL') ?? 'https://api.twitch.tv/helix';
    const helixBase = baseRaw.replace(/\/$/, '');

    const uniq = [...new Set(broadcasterIds.map((id) => id.trim()).filter(Boolean))];
    const CONCURRENCY = 8;

    for (let i = 0; i < uniq.length; i += CONCURRENCY) {
      const slice = uniq.slice(i, i + CONCURRENCY);
      await Promise.all(
        slice.map(async (broadcasterId) => {
          try {
            const url = `${helixBase}/channels/followers?broadcaster_id=${encodeURIComponent(broadcasterId)}&first=1`;
            const res = await fetch(url, {
              headers: {
                Authorization: `Bearer ${token}`,
                'Client-Id': clientId,
              },
            });
            if (!res.ok) return;
            const body = (await res.json()) as { total?: number };
            if (typeof body.total === 'number') out.set(broadcasterId, body.total);
          } catch {
            // Twitch обычно требует user token с moderator:read:followers
          }
        }),
      );
    }

    return out;
  }

  /**
   * Проверить, идёт ли стрим у пользователя (broadcaster).
   */
  async getStreamByUserId(userId: string, accessToken: string): Promise<{
    id: string;
    user_id: string;
    user_name: string;
    title: string;
    viewer_count: number;
    started_at: string;
    game_name?: string;
  } | null> {
    if (!accessToken && !this.apiClient) return null;
    try {
      const userClient = accessToken ? this.createUserApiClient(accessToken) : this.apiClient;
      if (!userClient) return null;
      const stream = await userClient.streams.getStreamByUserId(userId);
      
      if (!stream) return null;
      
      return {
        id: stream.id,
        user_id: stream.userId,
        user_name: stream.userName,
        title: stream.title ?? '',
        viewer_count: stream.viewers ?? 0,
        started_at: stream.startDate.toISOString(),
        game_name: stream.gameName,
      };
    } catch {
      return null;
    }
  }

  /**
   * Получить список каналов, на которые подписан пользователь (requires user:read:follows scope).
   */
  async getFollowings(userId: string, accessToken: string): Promise<Array<{
    broadcasterId: string;
    broadcasterName: string;
    broadcasterLogin: string;
    profileImageUrl?: string;
    followedAt: string;
    isLive?: boolean;
    viewerCount?: number;
  }>> {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const follows = await userClient.channels.getFollowedChannelsPaginated(userId).getAll();
      return follows.map((f) => ({
        broadcasterId: f.broadcasterId,
        broadcasterName: f.broadcasterDisplayName,
        broadcasterLogin: f.broadcasterName,
        followedAt: f.followDate.toISOString(),
      }));
    } catch (err) {
      this.logger.warn(
        `getFollowings(${userId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  async sendChatMessage(channelId: string, message: string, accessToken: string) {
    try {
      const userClient = this.createUserApiClient(accessToken);
      await userClient.chat.sendChatMessage(channelId, message);
      return { success: true };
    } catch (error) {
      this.logger.error('Error sending chat message:', error);
      return null;
    }
  }
}
