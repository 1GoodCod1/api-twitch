import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../redis/redis.service';
import { PrismaService } from '../prisma/prisma.service';
import { CHAT_MESSAGES_QUEUE } from './constants';
import type { ChatMessageEvent } from './twitch-chat.service';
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
  /** giveawayId -> channelLogin для part при окончании розыгрыша */
  private giveawayIdToLogin = new Map<string, string>();
  private joinedChannels = new Set<string>();
  
  // Ограничения для предотвращения утечек памяти
  private readonly MAX_CHANNELS = 100;
  
  /** Сохраняем ссылку на колбэк Redis подписки для корректной отписки */
  private giveawayEventsCallback?: (message: string) => void;

  constructor(
    @InjectQueue(CHAT_MESSAGES_QUEUE) private chatQueue: Queue,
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

        const event: ChatMessageEvent = {
          userId: msg.userInfo.userId,
          username: msg.userInfo.displayName || msg.userInfo.userName,
          message: text.trim(),
          channelId,
          timestamp: new Date(),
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
    } catch (error) {
      this.logger.error(`Failed to join #${normalizedChannel}:`, error);
    }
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
        this.giveawayIdToLogin.set(g.id, login);
        await this.joinChannel(login);
      }
    } catch (error) {
      this.logger.error('Error rejoining active channels:', error);
    }
  }

  private cleanup(): void {
    // Очищаем Maps для предотвращения утечек памяти
    this.loginToChannelId.clear();
    this.giveawayIdToLogin.clear();
    this.joinedChannels.clear();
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
   * Подписка на Twitch события для активных розыгрышей
   */
  private async subscribeToGiveawayEvents(): Promise<void> {
    try {
      if (this.isAppTokenAuth) {
        if (!this.eventSubSkippedLogged) {
          this.logger.warn('EventSub subscriptions skipped: user access token required (app token provided).');
          this.eventSubSkippedLogged = true;
        }
        return;
      }

      const active = await this.prisma.giveaway.findMany({
        where: { status: 'ACTIVE' },
        include: { streamer: true },
      });

      for (const giveaway of active) {
        const channelId = giveaway.streamer.twitchChannelId;
        
        // Подписываемся на follows
        this.eventSubListener?.onChannelFollow(channelId, channelId, (event) => {
          this.logger.log(`New follower: ${event.userDisplayName} -> ${event.broadcasterDisplayName}`);
          // Здесь можно добавить логику для обработки новых подписчиков
        });

        // Подписываемся на подписки
        this.eventSubListener?.onChannelSubscription(channelId, (event) => {
          this.logger.log(`New subscription: ${event.userDisplayName} (Tier ${event.tier})`);
          // Здесь можно добавить логику для обработки подписок
        });

        // Подписываемся на bits
        this.eventSubListener?.onChannelCheer(channelId, (event) => {
          this.logger.log(`Bits cheered: ${event.userDisplayName} - ${event.bits} bits`);
          // Здесь можно добавить логику для обработки bits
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
