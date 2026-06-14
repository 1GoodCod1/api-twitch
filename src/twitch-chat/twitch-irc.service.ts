import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import type Bull from 'bull';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../redis/redis.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CHAT_MESSAGES_QUEUE } from './constants.js';
import { ChatClient, parseChatMessage, type ParsedMessagePart } from '@twurple/chat';
import type { ChatMessagePart } from '../websocket/websocket-events.types.js';
import type { ChatMessageEvent } from './twitch-chat.service.js';
import { EventSubWsListener } from '@twurple/eventsub-ws';
import { ApiClient } from '@twurple/api';
import type { AppTokenAuthProvider } from '@twurple/auth';
import { PUBG_KEYS, PUBG_MEMBER_SEP, PUBG_REDIS_CHANNELS } from '../public-giveaway/public-giveaway.constants.js';
import { PublicGiveawayRuntimeService } from '../public-giveaway/public-giveaway-runtime.service.js';
import { PublicGiveawayChatProcessor } from '../public-giveaway/public-giveaway-chat.processor.js';
import { GiveawayChatRuntimeService } from './giveaway-chat-runtime.service.js';
import { BotChatEventSubService } from '../bot-chat/bot-chat-eventsub.service.js';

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
  /** channelId -> true: уже подписаны на stream.offline/online через EventSub */
  private streamEventSubChannels = new Set<string>();

  /** Префиксы cheermotes для bits (частые + cheer). */
  private static readonly CHEER_PREFIXES = [
    'cheer',
    'hype',
    'showlove',
    'party',
    'pride',
    'kappa',
    'kreygasm',
    'heyguys',
    'biblethump',
    'kappapride',
    'pogchamp',
    'mvp',
    'twitch',
    'bleedpurple',
    'prime',
    'stonks',
    'pog',
    'love',
    'goal',
    'lul',
    'swiftrage',
    'pixelbash',
    'bday',
    'shamrock',
    'carrot',
    'hypetrain',
    'corgo',
    'doritos',
    'bitboss',
    'muxa',
    'streamer',
    'fbirb',
    'fbbirthday',
    'bomb',
    'jam',
    'bop',
    'fire',
    'yay',
    'uni',
    'panic',
    'kapp',
    'merrychristmas',
    'holidaylog',
    'happynewyear',
    'newyear',
    'groundhog',
    'vohiyo',
    'worry',
  ];

  // Ограничения для предотвращения утечек памяти
  private readonly MAX_CHANNELS = 100;

  /** Не шлём messageParts, если это один текстовый фрагмент без эмодзи/bits — клиент рендерит `message`. */
  private static buildMessageParts(
    fullText: string,
    rawParts: ParsedMessagePart[],
  ): ChatMessagePart[] | undefined {
    if (!rawParts.length) {
      return undefined;
    }
    if (
      rawParts.length === 1 &&
      rawParts[0].type === 'text' &&
      rawParts[0].text === fullText
    ) {
      return undefined;
    }
    return rawParts.map((p): ChatMessagePart => {
      if (p.type === 'text') {
        return { type: 'text', text: p.text };
      }
      if (p.type === 'emote') {
        return { type: 'emote', id: p.id, name: p.name };
      }
      return { type: 'cheer', name: p.name, amount: p.amount };
    });
  }

  /** Сохраняем ссылку на колбэк Redis подписки для корректной отписки */
  private giveawayEventsCallback?: (message: string) => void;
  /** Колбэк публичных (эфемерных) розыгрышей: join/part канала по pubg:events. */
  private pubgEventsCallback?: (message: string) => void;

  constructor(
    @InjectQueue(CHAT_MESSAGES_QUEUE) private chatQueue: Bull.Queue,
    private redisService: RedisService,
    private prisma: PrismaService,
    private configService: ConfigService,
    private publicRuntime: PublicGiveawayRuntimeService,
    private publicProcessor: PublicGiveawayChatProcessor,
    private giveawayRuntime: GiveawayChatRuntimeService,
    private botChat: BotChatEventSubService,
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
        const userInfo = msg.userInfo;
        const username = userInfo.displayName || userInfo.userName;

        // ───────────────────────────────────────────────────────────────────
        // FAST PATH (публичные эфемерные розыгрыши): обрабатываем ИНЛАЙН, без Bull
        // и без парсинга эмодзи/бейджей. На firehose 60k+ это критично: дешёвая
        // in-memory проверка ключа + один атомарный Lua, никакого backlog очереди.
        // ───────────────────────────────────────────────────────────────────
        // Если активен EventSub-бот — публичный чат читает он (надёжнее IRC), пропускаем.
        const publicIds = this.publicRuntime.getActiveIdsForChannel(channelId);
        if (publicIds && publicIds.size > 0 && !this.botChat.isActive()) {
          void this.publicProcessor
            .handleChatMessage({
              userId: userInfo.userId,
              username,
              message: trimmedText,
              channelId,
              timestamp: new Date(),
            })
            .catch((err: unknown) => this.logger.warn('public fast-path error', err));
        }

        // ───────────────────────────────────────────────────────────────────
        // DB-путь (розыгрыши стримера с панелью чата): только если для канала есть
        // активный розыгрыш в БД. Иначе тяжёлый парсинг + Bull для firehose не нужен.
        // ───────────────────────────────────────────────────────────────────
        const dbIds = this.giveawayRuntime.getActiveGiveawayIdsForChannel(channelId);
        if (!dbIds || dbIds.size === 0) return;

        const badges = Array.from(userInfo.badges.entries()).map(([name, version]) => ({ name, version }));
        const rawParts = parseChatMessage(
          trimmedText,
          msg.emoteOffsets,
          msg.isCheer ? TwitchIrcService.CHEER_PREFIXES : undefined,
        );
        const messageParts: ChatMessagePart[] | undefined = TwitchIrcService.buildMessageParts(
          trimmedText,
          rawParts,
        );

        const event: ChatMessageEvent = {
          userId: userInfo.userId,
          username,
          message: trimmedText,
          channelId,
          timestamp: new Date(),
          userColor: userInfo.color,
          badges: badges.length > 0 ? badges : undefined,
          messageParts,
        };

        this.chatQueue.add(event, { removeOnComplete: true, removeOnFail: 100 }).catch((err: unknown) =>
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

      // EventSub по WebSocket требует user access token; app (client credentials) + WS → 400
      // "invalid transport and auth combination". Webhooks могут использовать app token.
      // @see https://dev.twitch.tv/docs/eventsub/handling-websocket-events/ (Migrating: Authentication)
      if (!this.isAppTokenAuth) {
        await this.initEventSub(clientId, clientSecret);
      } else {
        this.logger.warn(
          'EventSub WebSocket пропущен: используется только client credentials. ' +
            'Подписки stream.online/offline и др. для WS требуют user access token — иначе Twitch API отвечает 400.',
        );
      }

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

      // Публичные эфемерные розыгрыши: join/part канала по их событиям.
      this.pubgEventsCallback = (raw: string) => {
        try {
          const data = JSON.parse(raw) as {
            event?: string;
            channelId?: string;
            channelLogin?: string;
            loginHasMore?: boolean;
          };
          if (data.event === 'pubg-started' && data.channelId && data.channelLogin) {
            const login = data.channelLogin.toLowerCase();
            this.loginToChannelId.set(login, data.channelId);
            // Если EventSub-бот активен — он читает публичный чат, IRC не джойним.
            if (!this.botChat.isActive()) {
              void this.joinChannel(login);
            }
          } else if (data.event === 'pubg-ended' && data.channelLogin) {
            const login = data.channelLogin.toLowerCase();
            const stillRealGiveaway = [...this.giveawayIdToLogin.values()].includes(login);
            if (!data.loginHasMore && !stillRealGiveaway) {
              void this.partChannel(login);
            }
          }
        } catch (e) {
          this.logger.warn('pubg:events parse error', e);
        }
      };
      await this.redisService.subscribe(PUBG_REDIS_CHANNELS.events, this.pubgEventsCallback);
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
   * Подписка на stream.offline / stream.online через EventSub WebSocket.
   * Требует user access token; при только app token listener не создаётся (см. onModuleInit).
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
        this.giveawayIdToLogin.set(g.id, login);
        await this.joinChannel(login);
      }
    } catch (error) {
      this.logger.error('Error rejoining active channels:', error);
    }

    // Публичные эфемерные розыгрыши хранят активные каналы в Redis (нет строк в БД).
    // При активном EventSub-боте публичный чат читает он — IRC переподключать не нужно.
    try {
      if (this.botChat.isActive()) return;
      const members = await this.redisService.smembers(PUBG_KEYS.channels);
      for (const m of members) {
        const sep = m.indexOf(PUBG_MEMBER_SEP);
        if (sep === -1) continue;
        const login = m.slice(0, sep).toLowerCase();
        const channelId = m.slice(sep + 1);
        if (!login || !channelId) continue;
        this.loginToChannelId.set(login, channelId);
        await this.joinChannel(login);
      }
    } catch (error) {
      this.logger.error('Error rejoining public giveaway channels:', error);
    }
  }

  private cleanup(): void {
    this.loginToChannelId.clear();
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
   * stream.offline/online — только если EventSub WS поднят с user token (не client credentials).
   * follows/subs/bits — тоже user token; при app-only initEventSub не вызывается.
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

        if (channelLogin) {
          this.subscribeToStreamEvents(channelId, channelLogin);
        }

        if (this.isAppTokenAuth) {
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
    if (this.pubgEventsCallback) {
      await this.redisService.unsubscribe(PUBG_REDIS_CHANNELS.events, this.pubgEventsCallback);
      this.pubgEventsCallback = undefined;
    }
    
    this.cleanup();
    
    if (this.eventSubListener) {
      this.eventSubListener.stop();
      this.eventSubListener = null;
    }
    
    if (this.chatClient) {
      this.chatClient.quit();
      this.chatClient = null;
    }
  }
}
