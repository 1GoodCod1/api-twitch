import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import type Bull from 'bull';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../redis/redis.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CHAT_MESSAGES_QUEUE } from './constants.js';
import type { ChatMessageEvent } from './twitch-chat.service.js';
import { ChatClient } from '@twurple/chat';
import { EventSubWsListener } from '@twurple/eventsub-ws';
import { ApiClient } from '@twurple/api';
import type { AppTokenAuthProvider } from '@twurple/auth';

@Injectable()
export class TwitchIrcService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TwitchIrcService.name);
  private chatClient: ChatClient | null = null;
  private eventSubListener: EventSubWsListener | null = null;
  private authProvider: AppTokenAuthProvider | null = null;
  private isAppTokenAuth = false;
  private eventSubSkippedLogged = false;
  
  /** channelLogin (lowercase) -> channelId (Twitch user id) для вызова handleChatMessage */
  private loginToChannelId = new Map<string, string>();
  /** channelId -> внутренний streamerId (DB id) — для маршрутизации chat:raw */
  private channelIdToStreamerId = new Map<string, string>();
  /** giveawayId -> channelLogin для part при окончании розыгрыша */
  private giveawayIdToLogin = new Map<string, string>();
  private joinedChannels = new Set<string>();
  /** channelId -> true: уже подписаны на stream.offline/online через EventSub */
  private streamEventSubChannels = new Set<string>();

  // Ограничения для предотвращения утечек памяти
  private readonly MAX_CHANNELS = 100;

  /** Сохраняем ссылку на колбэк Redis подписки для корректной отписки */
  private giveawayEventsCallback?: (message: string) => void;

  constructor(
    @InjectQueue(CHAT_MESSAGES_QUEUE) private chatQueue: Bull.Queue,
    private redisService: RedisService,
    private prisma: PrismaService,
    private configService: ConfigService,
  ) {}

  async onModuleInit() {
    if (process.env.NODE_ENV === 'test') {
      return;
    }

    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
    const clientSecret = this.configService.get<string>('TWITCH_CLIENT_SECRET');

    if (!clientId || !clientSecret) {
      this.logger.warn('Twitch credentials not configured. Chat service disabled.');
      return;
    }

    try {
      // Создаем AppTokenAuthProvider для EventSub (НЕ для chat!)
      // Chat будет работать анонимно (read-only)
      // EventSub требует app access token для подписки на события
      const { AppTokenAuthProvider } = await import('@twurple/auth');
      this.authProvider = new AppTokenAuthProvider(clientId, clientSecret);
      this.isAppTokenAuth = true;

      // Для анонимного read-only доступа к чату НЕ нужен authProvider
      // Twurple/chat автоматически подключается как анонимный пользователь
      // Это позволяет читать сообщения из любого канала без авторизации
      this.chatClient = new ChatClient({
        channels: [],
        isAlwaysMod: false,
        readOnly: true, // Только чтение
      });

      // Обработчик сообщений
      this.chatClient.onMessage((channel, user, text, msg) => {
        const channelLogin = channel.toLowerCase().replace('#', '');
        const channelId = this.loginToChannelId.get(channelLogin);

        if (!channelId) return;

        const trimmedText = text.trim();
        const timestamp = new Date();

        // Мгновенная публикация для WebSocket-отображения (до Bull queue)
        const streamerId = this.channelIdToStreamerId.get(channelId);
        if (streamerId) {
          void this.redisService.publish(
            'chat:raw',
            JSON.stringify({
              streamerId,
              userId: msg.userInfo.userId,
              username: msg.userInfo.displayName || msg.userInfo.userName,
              message: trimmedText,
              timestamp: timestamp.toISOString(),
            }),
          );
        }

        const event: ChatMessageEvent = {
          userId: msg.userInfo.userId,
          username: msg.userInfo.displayName || msg.userInfo.userName,
          message: trimmedText,
          channelId,
          timestamp,
        };

        this.chatQueue.add(event).catch((err: unknown) =>
          this.logger.warn('chat queue add error', err)
        );
      });

      // Обработчик подключения
      this.chatClient.onConnect(() => {
        this.logger.log('Twitch Chat connected (@twurple/chat - anonymous read-only)');
        this.rejoinActiveChannels();
      });

      // Обработчик отключения
      this.chatClient.onDisconnect((manually, reason) => {
        if (!manually) {
          this.logger.warn(`Twitch Chat disconnected: ${reason?.message || 'Unknown reason'}`);
        }
      });

      // Подключаемся к чату
      await this.chatClient.connect();

      // Инициализируем EventSub для real-time событий (follows, subs, etc.)
      await this.initEventSub(clientId, clientSecret);

      // Подписываемся на события розыгрышей (сохраняем ссылку для отписки)
      this.giveawayEventsCallback = (raw: string) => {
        try {
          const data = JSON.parse(raw);
          const { event, giveawayId, channelId, channelLogin } = data;

          if (event === 'giveaway-started' && channelId && channelLogin) {
            const login = String(channelLogin).toLowerCase();
            this.loginToChannelId.set(login, channelId);
            this.giveawayIdToLogin.set(giveawayId, login);
            if (data.streamerId) this.channelIdToStreamerId.set(channelId, data.streamerId);
            this.joinChannel(login);
          } else if (event === 'giveaway-ended' && giveawayId) {
            // Не выходим из канала: чат остаётся виден после выбора победителя
            this.giveawayIdToLogin.delete(giveawayId);
          }
        } catch (e) {
          this.logger.warn('giveaway:events parse error', e);
        }
      };
      await this.redisService.subscribe('giveaway:events', this.giveawayEventsCallback);
    } catch (error) {
      this.logger.error('Failed to initialize Twitch Chat:', error);
    }
  }


  private async joinChannel(channel: string): Promise<void> {
    const normalizedChannel = channel.toLowerCase();
    
    if (this.joinedChannels.has(normalizedChannel)) {
      return;
    }

    // Защита от утечки памяти: ограничиваем количество каналов
    if (this.joinedChannels.size >= this.MAX_CHANNELS) {
      this.logger.warn(`Cannot join #${normalizedChannel}: maximum channels limit reached (${this.MAX_CHANNELS})`);
      return;
    }

    if (!this.chatClient) {
      this.logger.warn('Chat client not initialized');
      return;
    }

    try {
      await this.chatClient.join(normalizedChannel);
      this.joinedChannels.add(normalizedChannel);
      this.logger.log(`Joined #${normalizedChannel} (${this.joinedChannels.size}/${this.MAX_CHANNELS})`);

      const channelId = this.loginToChannelId.get(normalizedChannel);
      if (channelId) {
        this.subscribeToStreamEvents(channelId, normalizedChannel);
      }
    } catch (error) {
      this.logger.error(`Failed to join #${normalizedChannel}:`, error);
    }
  }

  private async partChannel(channelLogin: string): Promise<void> {
    const normalized = channelLogin.toLowerCase();
    if (!this.joinedChannels.has(normalized)) return;
    try {
      await this.chatClient?.part(normalized);
      this.joinedChannels.delete(normalized);
      this.loginToChannelId.delete(normalized);
      this.logger.log(`Parted #${normalized} (streamer went offline)`);
    } catch (error) {
      this.logger.error(`Failed to part #${normalized}:`, error);
    }
  }

  /**
   * Подписка на stream.offline / stream.online через EventSub (работает с app token).
   * Вызывается при каждом joinChannel; идемпотентна — повторная подписка пропускается.
   */
  private subscribeToStreamEvents(channelId: string, channelLogin: string): void {
    if (!this.eventSubListener || this.streamEventSubChannels.has(channelId)) return;
    this.streamEventSubChannels.add(channelId);

    this.eventSubListener.onStreamOffline(channelId, () => {
      this.logger.log(`#${channelLogin} went offline — parting IRC channel`);
      void this.partChannel(channelLogin);
    });

    this.eventSubListener.onStreamOnline(channelId, () => {
      this.logger.log(`#${channelLogin} came online`);
      const hasActiveGiveaway = [...this.giveawayIdToLogin.values()].some(
        (l) => l === channelLogin.toLowerCase(),
      );
      if (hasActiveGiveaway) {
        void this.joinChannel(channelLogin);
      }
    });
  }

  private async rejoinActiveChannels(): Promise<void> {
    try {
      const active = await this.prisma.giveaway.findMany({
        where: { status: 'ACTIVE' },
        include: { streamer: true },
      });
      
      for (const g of active) {
        const login = (g.streamer.twitchUsername || '').toLowerCase();
        if (!login) continue;

        this.loginToChannelId.set(login, g.streamer.twitchChannelId);
        this.channelIdToStreamerId.set(g.streamer.twitchChannelId, g.streamer.id);
        this.giveawayIdToLogin.set(g.id, login);
        await this.joinChannel(login);
      }
    } catch (error) {
      this.logger.error('Error rejoining active channels:', error);
    }
  }

  private cleanup(): void {
    this.loginToChannelId.clear();
    this.channelIdToStreamerId.clear();
    this.giveawayIdToLogin.clear();
    this.joinedChannels.clear();
    this.streamEventSubChannels.clear();
  }

  /**
   * Инициализация EventSub WebSocket для real-time событий
   * Подписываемся на follows, subs и другие события
   */
  private async initEventSub(clientId: string, clientSecret: string): Promise<void> {
    try {
      // Создаем ApiClient для EventSub
      const apiClient = new ApiClient({ 
        authProvider: this.authProvider!
      });

      // Создаем EventSub listener
      this.eventSubListener = new EventSubWsListener({ apiClient });

      // Логирование успешного подключения
      this.logger.log('EventSub listener created successfully');

      // Запускаем listener
      await this.eventSubListener.start();
      this.logger.log('EventSub WebSocket started');

      // Подписываемся на события при старте розыгрыша
      await this.subscribeToGiveawayEvents();
    } catch (error) {
      this.logger.error('Failed to initialize EventSub:', error);
    }
  }

  /**
   * Подписка на Twitch события для активных розыгрышей.
   * stream.offline/online — работает с app token, подписываемся всегда.
   * follows/subs/bits — требуют user token, пропускаем при app token.
   */
  private async subscribeToGiveawayEvents(): Promise<void> {
    try {
      const active = await this.prisma.giveaway.findMany({
        where: { status: 'ACTIVE' },
        include: { streamer: true },
      });

      for (const giveaway of active) {
        const channelId = giveaway.streamer.twitchChannelId;
        const channelLogin = (giveaway.streamer.twitchUsername || '').toLowerCase();

        // stream.offline / stream.online работают с app token
        if (channelLogin) {
          this.subscribeToStreamEvents(channelId, channelLogin);
        }

        if (this.isAppTokenAuth) {
          // follows, subs, bits требуют user access token — пропускаем
          if (!this.eventSubSkippedLogged) {
            this.logger.warn('EventSub follow/sub/bits subscriptions skipped: user access token required.');
            this.eventSubSkippedLogged = true;
          }
          continue;
        }

        this.eventSubListener?.onChannelFollow(channelId, channelId, (event) => {
          this.logger.log(`New follower: ${event.userDisplayName} -> ${event.broadcasterDisplayName}`);
        });

        this.eventSubListener?.onChannelSubscription(channelId, (event) => {
          this.logger.log(`New subscription: ${event.userDisplayName} (Tier ${event.tier})`);
        });

        this.eventSubListener?.onChannelCheer(channelId, (event) => {
          this.logger.log(`Bits cheered: ${event.userDisplayName} - ${event.bits} bits`);
        });
      }
    } catch (error) {
      this.logger.error('Error subscribing to EventSub events:', error);
    }
  }

  async onModuleDestroy() {
    // Отписываемся от Redis канала
    if (this.giveawayEventsCallback) {
      await this.redisService.unsubscribe('giveaway:events', this.giveawayEventsCallback);
      this.giveawayEventsCallback = undefined;
    }
    
    this.cleanup();
    
    if (this.eventSubListener) {
      await this.eventSubListener.stop();
      this.eventSubListener = null;
    }
    
    if (this.chatClient) {
      await this.chatClient.quit();
      this.chatClient = null;
    }
  }
}
