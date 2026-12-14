import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { ApiClient } from '@twurple/api';
import { EventSubWsListener } from '@twurple/eventsub-ws';
import { RedisService } from '../redis/redis.service.js';
import { BotAuthService } from './bot-auth.service.js';
import { PublicGiveawayChatProcessor } from '../public-giveaway/public-giveaway-chat.processor.js';
import { PromService } from '../metrics/prom.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BotChatSenderService } from './bot-chat-sender.service.js';
import {
  PUBG_KEYS,
  PUBG_REDIS_CHANNELS,
  type PublicGiveawayMeta,
} from '../public-giveaway/public-giveaway.constants.js';

type ChatSub = ReturnType<EventSubWsListener['onChannelChatMessage']>;

/** Сообщение чата для обработчика команд (бот сидит на канале, где включены команды). */
export interface BotChatMessage {
  channelId: string;
  chatterId: string;
  chatterLogin: string;
  chatterName: string;
  text: string;
  messageId: string;
  /** Значки Twitch: broadcaster, moderator, vip, subscriber, founder… */
  badges: Record<string, string>;
}

/**
 * Чтение чата публичных розыгрышей через EventSub WebSocket на токене бот-аккаунта.
 * Надёжная доставка (без семплинга IRC) — правильный путь для 60k+ онлайна.
 * Подписка на channel.chat.message создаётся при старте публичного розыгрыша и
 * снимается, когда на канале не осталось активных. Сообщения идут в тот же
 * publicProcessor (Lua-регистрация) — остальная механика без изменений.
 */
@Injectable()
export class BotChatEventSubService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BotChatEventSubService.name);
  private listener: EventSubWsListener | null = null;
  private botUserId: string | null = null;
  private readonly subs = new Map<string, ChatSub>();
  private readonly channelGiveaways = new Map<string, Set<string>>();
  /** Каналы, где у стримера включены бот и команды: на них бот сидит постоянно */
  private readonly commandChannels = new Set<string>();
  private commandHandler?: (msg: BotChatMessage) => Promise<void>;
  private eventsCallback?: (message: string) => void;

  constructor(
    private readonly redis: RedisService,
    private readonly botAuth: BotAuthService,
    private readonly publicProcessor: PublicGiveawayChatProcessor,
    private readonly prom: PromService,
    private readonly prisma: PrismaService,
    private readonly sender: BotChatSenderService,
  ) {}

  /** Обработчик команд чата (регистрирует ChatCommandsModule, чтобы не было цикла модулей). */
  registerCommandHandler(handler: (msg: BotChatMessage) => Promise<void>): void {
    this.commandHandler = handler;
  }

  /** Идёт ли на канале открытый (публичный) розыгрыш — для ответа на !рег */
  hasPublicGiveaway(channelId: string): boolean {
    return (this.channelGiveaways.get(channelId)?.size ?? 0) > 0;
  }

  /** Включить/выключить постоянное чтение чата канала ради команд. */
  setCommandChannel(channelId: string, on: boolean): void {
    if (!channelId) return;
    if (on) {
      this.commandChannels.add(channelId);
      this.subscribeChannel(channelId);
    } else {
      this.commandChannels.delete(channelId);
      if (!this.channelGiveaways.has(channelId)) this.unsubscribeChannel(channelId);
    }
  }

  /** Каналы с включёнными ботом и командами — из базы (старт и переавторизация бота). */
  private async loadCommandChannels(): Promise<void> {
    try {
      const rows = await this.prisma.streamer.findMany({
        where: { botEnabled: true, botCommands: true, isActive: true },
        select: { twitchChannelId: true },
      });
      for (const r of rows) this.setCommandChannel(r.twitchChannelId, true);
    } catch (err) {
      this.logger.warn(
        `loadCommandChannels failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Синхронизирует прометей-гейджи здоровья читателя с текущим состоянием. */
  private syncGauges(): void {
    this.prom.setEventsubSubscriptions(this.subs.size);
    this.prom.setBotActive(this.isActive());
  }

  /** Активен ли EventSub-путь (бот авторизован, listener поднят). IRC использует как фолбэк. */
  isActive(): boolean {
    return !!this.listener && !!this.botUserId;
  }

  /** Краткий статус listener'а для диагностики. */
  getStatus(): { active: boolean; botUserId: string | null; subscribedChannels: number } {
    return {
      active: this.isActive(),
      botUserId: this.botUserId,
      subscribedChannels: this.subs.size,
    };
  }

  /** Перезапуск listener'а после (пере)авторизации бота — без рестарта приложения. */
  async reload(): Promise<void> {
    for (const sub of this.subs.values()) {
      try {
        sub.stop();
      } catch {
        /* ignore */
      }
    }
    this.subs.clear();
    this.channelGiveaways.clear();
    this.commandChannels.clear();
    this.sender.reset();
    if (this.listener) {
      try {
        this.listener.stop();
      } catch {
        /* ignore */
      }
      this.listener = null;
    }
    this.botUserId = null;
    await this.buildListener();
    if (this.isActive()) {
      await this.resyncActiveChannels();
      await this.loadCommandChannels();
    }
  }

  async onModuleInit(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    await this.buildListener();
    this.eventsCallback = (message: string) => this.handleEvent(message);
    await this.redis.subscribe(PUBG_REDIS_CHANNELS.events, this.eventsCallback);
    if (this.isActive()) {
      await this.resyncActiveChannels();
      await this.loadCommandChannels();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.eventsCallback) {
      await this.redis.unsubscribe(PUBG_REDIS_CHANNELS.events, this.eventsCallback);
      this.eventsCallback = undefined;
    }
    for (const sub of this.subs.values()) {
      try {
        sub.stop();
      } catch {
        /* ignore */
      }
    }
    this.subs.clear();
    this.channelGiveaways.clear();
    if (this.listener) {
      this.listener.stop();
      this.listener = null;
    }
    this.syncGauges();
  }

  private async buildListener(): Promise<void> {
    try {
      const built = await this.botAuth.buildAuthProvider();
      if (!built) {
        this.logger.warn(
          'Бот-читатель не авторизован — EventSub-чат выключен (используется IRC-фолбэк). ' +
            'Открой /auth/bot/twitch (в инкогнито, под бот-аккаунтом) и нажми Authorize.',
        );
        return;
      }
      this.botUserId = built.userId;
      const apiClient = new ApiClient({ authProvider: built.authProvider });
      this.listener = new EventSubWsListener({ apiClient });
      this.listener.onUserSocketDisconnect((_userId, error) => {
        if (error) {
          this.prom.incEventsubReconnect();
          this.logger.warn(`EventSub WS disconnected: ${error.message}`);
        }
      });
      this.listener.start();
      this.logger.log(`EventSub chat listener запущен (bot userId ${this.botUserId})`);
    } catch (err) {
      this.logger.error(
        `buildListener failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.listener = null;
      this.botUserId = null;
    }
    this.syncGauges();
  }

  private handleEvent(raw: string): void {
    try {
      const data = JSON.parse(raw) as { event?: string; id?: string; channelId?: string };
      if (!data.channelId || !data.id) return;

      if (data.event === 'pubg-started') {
        let set = this.channelGiveaways.get(data.channelId);
        if (!set) {
          set = new Set<string>();
          this.channelGiveaways.set(data.channelId, set);
        }
        const wasEmpty = set.size === 0;
        set.add(data.id);
        if (wasEmpty) this.subscribeChannel(data.channelId);
      } else if (data.event === 'pubg-ended') {
        const set = this.channelGiveaways.get(data.channelId);
        if (!set) return;
        set.delete(data.id);
        if (set.size === 0) {
          this.channelGiveaways.delete(data.channelId);
          // Канал с командами бот не покидает
          if (!this.commandChannels.has(data.channelId)) this.unsubscribeChannel(data.channelId);
        }
      }
    } catch (err) {
      this.logger.warn(
        `pubg:events parse error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private subscribeChannel(channelId: string): void {
    if (!this.listener || !this.botUserId || this.subs.has(channelId)) return;
    const sub = this.listener.onChannelChatMessage(channelId, this.botUserId, (e) => {
      const channel = e.broadcasterId;
      if (this.channelGiveaways.has(channel)) {
        void this.publicProcessor
          .handleChatMessage(
            {
              userId: e.chatterId,
              username: e.chatterDisplayName || e.chatterName,
              message: e.messageText,
              channelId: channel,
              timestamp: new Date(),
            },
            'eventsub',
          )
          .catch((err: unknown) => this.logger.warn('eventsub chat handler error', err));
      }
      // Команды: только сообщения с «!», свои сообщения бота пропускаем
      if (
        this.commandHandler &&
        this.commandChannels.has(channel) &&
        e.chatterId !== this.botUserId &&
        e.messageText.trimStart().startsWith('!')
      ) {
        void this.commandHandler({
          channelId: channel,
          chatterId: e.chatterId,
          chatterLogin: e.chatterName,
          chatterName: e.chatterDisplayName || e.chatterName,
          text: e.messageText.trim(),
          messageId: e.messageId,
          badges: e.badges,
        }).catch((err: unknown) => this.logger.warn('chat command handler error', err));
      }
    });
    this.subs.set(channelId, sub);
    this.syncGauges();
    this.logger.log(`EventSub chat subscribed: channel ${channelId}`);
  }

  private unsubscribeChannel(channelId: string): void {
    const sub = this.subs.get(channelId);
    if (!sub) return;
    try {
      sub.stop();
    } catch {
      /* ignore */
    }
    this.subs.delete(channelId);
    this.syncGauges();
    this.logger.log(`EventSub chat unsubscribed: channel ${channelId}`);
  }

  /** После рестарта: переподписываемся на каналы активных публичных розыгрышей. */
  private async resyncActiveChannels(): Promise<void> {
    try {
      const ids = await this.redis.smembers(PUBG_KEYS.active);
      for (const id of ids) {
        const raw = await this.redis.get(PUBG_KEYS.meta(id));
        if (!raw) continue;
        const meta = JSON.parse(raw) as PublicGiveawayMeta;
        if (meta.status !== 'active') continue;
        let set = this.channelGiveaways.get(meta.channelId);
        if (!set) {
          set = new Set<string>();
          this.channelGiveaways.set(meta.channelId, set);
        }
        const wasEmpty = set.size === 0;
        set.add(meta.id);
        if (wasEmpty) this.subscribeChannel(meta.channelId);
      }
    } catch (err) {
      this.logger.warn(
        `resyncActiveChannels failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
