import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiClient, type HelixStream } from '@twurple/api';
import { AppTokenAuthProvider, StaticAuthProvider } from '@twurple/auth';
import type { TwitchChannelSearchHit } from '../websocket/websocket-events.types.js';

const USER_BY_ID_CACHE_TTL_MS = 5 * 60 * 1000;
const HELIX_BATCH_USER_IDS = 100;
const NON_AFFILIATE_BROADCAST_CACHE_MS = 120_000;

export interface HelixUserSummary {
  id: string;
  login: string;
  display_name: string;
  profile_image_url?: string;
  created_at?: string;
  followersCount?: number;
  followingCount?: number;
}

const CACHE_MAX_SIZE = 10_000;
const CACHE_GC_INTERVAL_MS = 10 * 60 * 1000;
const USER_CLIENT_CACHE_TTL_MS = 3.5 * 60 * 60 * 1000;
const USER_CLIENT_CACHE_MAX = 500;

@Injectable()
export class TwitchService implements OnModuleInit {
  private readonly logger = new Logger(TwitchService.name);
  private apiClient: ApiClient | undefined;
  private appAuthProvider: AppTokenAuthProvider | undefined;
  private userByIdCache = new Map<string, { user: HelixUserSummary; expiresAt: number }>();
  private nonAffiliateBroadcastCache = new Map<string, { value: boolean; expiresAt: number }>();
  private userApiClientCache = new Map<string, { client: ApiClient; expiresAt: number }>();
  private cacheGcTimer: NodeJS.Timeout | undefined;

  constructor(private configService: ConfigService) {}

  private purgeCaches(): void {
    const now = Date.now();
    for (const [k, v] of this.userByIdCache) {
      if (v.expiresAt <= now) this.userByIdCache.delete(k);
    }
    for (const [k, v] of this.nonAffiliateBroadcastCache) {
      if (v.expiresAt <= now) this.nonAffiliateBroadcastCache.delete(k);
    }
    for (const [k, v] of this.userApiClientCache) {
      if (v.expiresAt <= now) this.userApiClientCache.delete(k);
    }
    // Если после GC кэш всё ещё большой — удаляем самые старые записи (LRU-lite)
    for (const [cache, max] of [
      [this.userByIdCache, CACHE_MAX_SIZE],
      [this.nonAffiliateBroadcastCache, CACHE_MAX_SIZE],
      [this.userApiClientCache, USER_CLIENT_CACHE_MAX],
    ] as [Map<string, unknown>, number][]) {
      if (cache.size > max) {
        const overflow = cache.size - max;
        let i = 0;
        for (const k of cache.keys()) {
          if (i++ >= overflow) break;
          cache.delete(k);
        }
      }
    }
  }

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
  async isNonAffiliateAllowedByBroadcastActivity(
    twitchBroadcasterUserId: string,
  ): Promise<boolean> {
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
        const { data } = await this.apiClient!.videos.getVideosByUser(id, {
          type: 'archive',
          limit: 1,
        });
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
    this.cacheGcTimer = setInterval(() => this.purgeCaches(), CACHE_GC_INTERVAL_MS).unref();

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

  private createUserApiClient(accessToken: string): ApiClient {
    const now = Date.now();
    const cached = this.userApiClientCache.get(accessToken);
    if (cached && cached.expiresAt > now) return cached.client;

    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID')!;
    const client = new ApiClient({ authProvider: new StaticAuthProvider(clientId, accessToken) });
    this.userApiClientCache.set(accessToken, { client, expiresAt: now + USER_CLIENT_CACHE_TTL_MS });
    return client;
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
          (err instanceof Error ? err.message : String(err)),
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
        email: undefined,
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
        email: undefined,
        profile_image_url: user.profilePictureUrl,
      };
    } catch {
      return null;
    }
  }

  async getUserById(userId: string, _accessToken: string = '') {
    const cached = this.userByIdCache.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.user;
    if (!this.apiClient) return null;
    try {
      // Public endpoint — always use app-token ApiClient, not a user-token wrapper
      const user = await this.apiClient.users.getUserById(userId);

      if (!user) return null;

      const userData = {
        id: user.id,
        login: user.name,
        display_name: user.displayName,
        profile_image_url: user.profilePictureUrl,
        created_at:
          user.creationDate instanceof Date
            ? user.creationDate.toISOString()
            : new Date(user.creationDate).toISOString(),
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
  async getBroadcasterTypeByHelixUserId(
    userId: string,
  ): Promise<'' | 'affiliate' | 'partner' | null> {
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

  /** Значки чата: «set/version» → url (2x). Глобальные + канала, если передан id. */
  async getChatBadges(channelId?: string): Promise<Record<string, string>> {
    if (!this.apiClient) return {};
    const out: Record<string, string> = {};
    const add = (
      sets: { id: string; versions: { id: string; getImageUrl(scale: 1 | 2 | 4): string }[] }[],
    ) => {
      for (const set of sets)
        for (const v of set.versions) out[`${set.id}/${v.id}`] = v.getImageUrl(2);
    };
    try {
      add(await this.apiClient.chat.getGlobalBadges());
      if (channelId) add(await this.apiClient.chat.getChannelBadges(channelId));
    } catch (err) {
      this.logger.warn(
        `getChatBadges: Twitch API error — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return out;
  }

  /** Аватарки пачкой: до 100 логинов за один запрос Helix. login (нижний регистр) → url. */
  async getAvatarsByLogins(logins: string[]): Promise<Record<string, string>> {
    if (!this.apiClient || logins.length === 0) return {};
    const out: Record<string, string> = {};
    for (let i = 0; i < logins.length; i += 100) {
      const chunk = logins.slice(i, i + 100);
      try {
        const users = await this.apiClient.users.getUsersByNames(chunk);
        for (const u of users) out[u.name.toLowerCase()] = u.profilePictureUrl;
      } catch (err) {
        this.logger.warn(
          `getAvatarsByLogins: Twitch API error — ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return out;
  }

  async getUserByUsername(username: string, _accessToken: string = '') {
    // Always use the app-token ApiClient — getUserByName is a public endpoint
    // that requires an app access token, not a user token. StaticAuthProvider
    // wrapping an app token would fail twurple's token-type validation.
    if (!this.apiClient) return null;
    const client = this.apiClient;
    try {
      const user = await client.users.getUserByName(username);
      if (!user) return null;
      return {
        id: user.id,
        login: user.name,
        display_name: user.displayName,
        profile_image_url: user.profilePictureUrl,
      };
    } catch (err) {
      // @twurple бросает ApiResponseError с statusCode при HTTP-ошибках.
      // 404 / пустой ответ — пользователь не существует, возвращаем null.
      // Всё остальное (401, 429, 5xx) пробрасываем, чтобы caller мог отличить
      // «не найден» от «API недоступен».
      const status =
        err && typeof err === 'object' && 'statusCode' in err
          ? (err as { statusCode: number }).statusCode
          : undefined;
      if (status === 404) return null;
      this.logger.warn(
        `getUserByUsername("${username}"): Twitch API error ${status ?? 'unknown'} — ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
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

  /**
   * Refreshes a Twitch user access token using their refresh token.
   * Calls official Twitch OAuth endpoint: POST https://id.twitch.tv/oauth2/token
   */
  async refreshUserToken(refreshToken: string): Promise<{
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    scope?: string[];
  } | null> {
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
    const clientSecret = this.configService.get<string>('TWITCH_CLIENT_SECRET');
    if (!clientId || !clientSecret || !refreshToken?.trim()) {
      this.logger.warn(
        'refreshUserToken: missing TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET or refreshToken',
      );
      return null;
    }

    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken.trim(),
        client_id: clientId,
        client_secret: clientSecret,
      });

      const res = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        this.logger.warn(`Failed to refresh Twitch user token: HTTP ${res.status} ${errText}`);
        return null;
      }

      const data = (await res.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
        scope?: string[];
      };

      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresIn: data.expires_in,
        scope: data.scope,
      };
    } catch (err) {
      this.logger.error(
        `Error refreshing Twitch user token: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * Returns channels that userId follows.
   * Requires user access token with user:read:follows scope.
   * Uses Helix GET /channels/followed — official, ToS-safe.
   */
  async getFollowedChannels(
    userId: string,
    userAccessToken: string,
  ): Promise<
    { channelId: string; channelLogin: string; channelName: string; followedAt: string }[]
  > {
    const client = this.createUserApiClient(userAccessToken);
    const result = await client.channels.getFollowedChannelsPaginated(userId).getAll();
    return result.map((f) => ({
      channelId: f.broadcasterId,
      channelLogin: f.broadcasterName.toLowerCase(),
      channelName: f.broadcasterDisplayName,
      followedAt: f.followDate.toISOString(),
    }));
  }

  /**
   * Batch-fetches profile_image_url for up to HELIX_BATCH_USER_IDS ids per request.
   * Uses app token (public data — no user scope needed).
   * Returns a Map<userId, avatarUrl>.
   */
  async getUserAvatarsBatch(
    userIds: string[],
    _appAccessToken: string = '',
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (!userIds.length || !this.apiClient) return result;

    const chunks: string[][] = [];
    for (let i = 0; i < userIds.length; i += HELIX_BATCH_USER_IDS) {
      chunks.push(userIds.slice(i, i + HELIX_BATCH_USER_IDS));
    }

    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const users = await this.apiClient!.users.getUsersByIds(chunk);
          for (const u of users) {
            if (u.profilePictureUrl) result.set(u.id, u.profilePictureUrl);
          }
        } catch (err) {
          this.logger.warn(
            `getUserAvatarsBatch chunk error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );

    return result;
  }

  /**
   * Returns the total follower count for a channel via direct Helix fetch.
   * GET /helix/channels/followers supports app access tokens for the total count.
   * twurple's getChannelFollowers enforces user-token scope, so we bypass it.
   */
  async getChannelFollowersCount(broadcasterId: string): Promise<number | undefined> {
    if (!this.appAuthProvider) return undefined;
    try {
      const token = await this.appAuthProvider.getAppAccessToken();
      const clientId = this.configService.get<string>('TWITCH_CLIENT_ID')!;
      const res = await fetch(
        `https://api.twitch.tv/helix/channels/followers?broadcaster_id=${encodeURIComponent(broadcasterId)}&first=1`,
        { headers: { 'Client-ID': clientId, Authorization: `Bearer ${token.accessToken}` } },
      );
      if (!res.ok) return undefined;
      const data = (await res.json()) as { total?: number };
      return data.total;
    } catch {
      return undefined;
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
  /** Максимум читаемых подписчиков за один вызов — защита от unbounded пагинации на больших каналах. */
  private static readonly SUBSCRIBER_FETCH_LIMIT = 50_000;

  async getChannelSubscriberIds(channelId: string, accessToken: string): Promise<string[]> {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const ids: string[] = [];
      const paginator = userClient.subscriptions.getSubscriptionsPaginated(channelId);
      for await (const sub of paginator) {
        ids.push(sub.userId);
        if (ids.length >= TwitchService.SUBSCRIBER_FETCH_LIMIT) {
          this.logger.warn(
            `getChannelSubscriberIds: hit ${TwitchService.SUBSCRIBER_FETCH_LIMIT} limit for channel ${channelId}`,
          );
          break;
        }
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
      return vips.data.map((vip) => vip.id);
    } catch {
      return [];
    }
  }

  async getModerators(channelId: string, accessToken: string): Promise<string[]> {
    try {
      const userClient = this.createUserApiClient(accessToken);
      const mods = await userClient.moderation.getModerators(channelId);
      return mods.data.map((mod) => mod.userId);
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

      return results.data.map((channel) => ({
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

  /**
   * Проверить, идёт ли стрим у пользователя (broadcaster).
   */
  async getStreamByUserId(
    userId: string,
    _accessToken: string = '',
  ): Promise<{
    id: string;
    user_id: string;
    user_name: string;
    title: string;
    viewer_count: number;
    started_at: string;
    game_name?: string;
  } | null> {
    if (!this.apiClient) return null;
    try {
      const stream = await this.apiClient.streams.getStreamByUserId(userId);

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

  async getStreamsByUserIds(userIds: string[]): Promise<
    Record<
      string,
      {
        live: boolean;
        /** id трансляции: новый на каждый эфир */
        id?: string;
        title?: string;
        viewerCount?: number;
        gameName?: string;
        startedAt?: string;
      }
    >
  > {
    const result: Record<
      string,
      {
        live: boolean;
        id?: string;
        title?: string;
        viewerCount?: number;
        gameName?: string;
        startedAt?: string;
      }
    > = {};
    if (!userIds.length || !this.apiClient) return result;
    try {
      // Helix отдаёт до 100 каналов за запрос
      const streams: HelixStream[] = [];
      for (let i = 0; i < userIds.length; i += 100) {
        streams.push(
          ...(await this.apiClient.streams.getStreamsByUserIds(userIds.slice(i, i + 100))),
        );
      }
      for (const s of streams) {
        result[s.userId] = {
          live: true,
          id: s.id,
          title: s.title ?? '',
          viewerCount: s.viewers ?? 0,
          gameName: s.gameName ?? '',
          startedAt:
            s.startDate instanceof Date
              ? s.startDate.toISOString()
              : new Date(s.startDate).toISOString(),
        };
      }
    } catch (err) {
      this.logger.warn(
        'getStreamsByUserIds error: ' + (err instanceof Error ? err.message : String(err)),
      );
    }
    return result;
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
