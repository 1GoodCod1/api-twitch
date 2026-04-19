import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiClient } from '@twurple/api';
import { AppTokenAuthProvider, AccessToken, type AuthProvider } from '@twurple/auth';
import type { TwitchChannelSearchHit } from '../websocket/websocket-events.types.js';

const USER_BY_ID_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min — снижаем 429 от Twitch при повторных запросах статов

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

  constructor(private configService: ConfigService) {}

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
  async getCurrentUser(accessToken: string): Promise<{ id: string; login: string; display_name: string; email?: string; profile_image_url?: string } | null> {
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
