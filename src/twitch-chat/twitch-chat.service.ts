import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type Bull from 'bull';
import { GiveawayRule } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { ParticipantsService } from '../participants/participants.service.js';
import { ParticipantRegistrationService } from '../participants/participant-registration.service.js';
import { ParticipantValidationService } from '../participants/participant-validation.service.js';
import { RulesEngineService } from '../rules-engine/rules-engine.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { WebsocketGateway } from '../websocket/websocket.gateway.js';
import { WinnersService } from '../winners/winners.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import type { ChatMessagePart, StreamerChatMessagePayload } from '../websocket/websocket-events.types.js';

export interface ChatMessageEvent {
  userId: string;
  username: string;
  message: string;
  channelId: string;
  timestamp: Date;
  userColor?: string;
  badges?: Array<{ name: string; version: string }>;
  messageParts?: ChatMessagePart[];
}

const GIVEAWAY_CACHE_TTL_MS = 60_000; // 1 min
const GIVEAWAY_CACHE_MAX_SIZE = 100; // Максимум 100 розыгрышей в кеше
const USER_CACHE_TTL_SEC = 3600; // 1 hour
const CHAT_MESSAGE_BATCH_INTERVAL_MS = 500; // 0.5 sec — мгновенное сохранение в БД
const CHAT_MESSAGE_BATCH_MAX = 100; // Меньший батч для быстрой записи

/** Буква или цифра (латиница, кириллица, цифры) — для проверки границ слова. */
const WORD_CHAR_REGEX = /[a-zA-Z0-9\u0400-\u04FF]/;

/**
 * Проверяет, что сообщение содержит ключевое слово как отдельное «слово»,
 * а не как подстроку внутри другого слова. Например: "+" не совпадает с "+в", "+привет".
 */
function messageMatchesKeywordAsWhole(keyword: string, message: string): boolean {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return true;
  const msg = message.trim().toLowerCase();
  let idx = msg.indexOf(kw);
  while (idx !== -1) {
    const charBefore = idx > 0 ? msg[idx - 1] : null;
    const charAfter = idx + kw.length < msg.length ? msg[idx + kw.length] : null;
    const wordCharBefore = charBefore != null && WORD_CHAR_REGEX.test(charBefore);
    const wordCharAfter = charAfter != null && WORD_CHAR_REGEX.test(charAfter);
    if (!wordCharBefore && !wordCharAfter) return true;
    idx = msg.indexOf(kw, idx + 1);
  }
  return false;
}

interface ChatMessageBatchRow {
  userId: string;
  giveawayId: string;
  twitchUserId: string;
  twitchUsername: string;
  message: string;
  channelId: string;
  timestamp: Date;
}

@Processor('chat-messages')
@Injectable()
export class TwitchChatService implements OnModuleInit, OnModuleDestroy {
  /** Канал -> множество id активных розыгрышей (до 2 на стримера). */
  private activeGiveaways = new Map<string, Set<string>>();
  /** giveawayId -> twitchUserId победителей, ожидающих ответа в чате */
  private pendingWinnersByGiveaway = new Map<string, Set<string>>();
  private giveawayCache = new Map<
    string,
    { giveaway: { id: string; status: string; streamerId: string; streamer: unknown; rules: unknown; settings: unknown }; expiresAt: number }
  >();
  private chatMessageBuffer: ChatMessageBatchRow[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  
  /** Сохраняем ссылки на колбэки Redis подписок для корректной отписки */
  private giveawayEventsCallback?: (message: string) => void;
  private giveawayWildcardCallback?: (message: string) => void;

  constructor(
    private prisma: PrismaService,
    private redisService: RedisService,
    private participantsService: ParticipantsService,
    private participantRegistration: ParticipantRegistrationService,
    private participantValidation: ParticipantValidationService,
    private rulesEngine: RulesEngineService,
    private twitchService: TwitchService,
    private websocketGateway: WebsocketGateway,
    private winnersService: WinnersService,
    private cryptoService: CryptoService,
  ) {}

  async onModuleInit() {
    await this.loadActiveGiveaways();
    await this.setupGiveawayEventsSubscription();
    this.flushTimer = setInterval(() => this.flushChatMessageBuffer(), CHAT_MESSAGE_BATCH_INTERVAL_MS);
  }

  async onModuleDestroy() {
    if (this.giveawayWildcardCallback) {
      await this.redisService.unsubscribe('giveaway:*', this.giveawayWildcardCallback);
      this.giveawayWildcardCallback = undefined;
    }
    if (this.giveawayEventsCallback) {
      await this.redisService.unsubscribe('giveaway:events', this.giveawayEventsCallback);
      this.giveawayEventsCallback = undefined;
    }

    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushChatMessageBuffer();

    this.activeGiveaways.clear();
    this.giveawayCache.clear();
    this.pendingWinnersByGiveaway.clear();
  }

  /** Flush batched chat messages to DB (createMany). */
  private async flushChatMessageBuffer(): Promise<void> {
    if (this.chatMessageBuffer.length === 0) return;
    const batch = this.chatMessageBuffer.splice(0, CHAT_MESSAGE_BATCH_MAX);
    try {
      await this.prisma.chatMessage.createMany({
        data: batch.map((r) => ({
          userId: r.userId,
          giveawayId: r.giveawayId,
          twitchUserId: r.twitchUserId,
          twitchUsername: r.twitchUsername,
          message: r.message,
          channelId: r.channelId,
          timestamp: r.timestamp,
        })),
      });
    } catch (err) {
      console.error('flushChatMessageBuffer error', err);
      this.chatMessageBuffer.push(...batch);
    }
  }

  private pushChatMessageToBuffer(row: ChatMessageBatchRow): void {
    this.chatMessageBuffer.push(row);
    if (this.chatMessageBuffer.length >= CHAT_MESSAGE_BATCH_MAX) {
      this.flushChatMessageBuffer().catch((err) => console.error('flushChatMessageBuffer error', err));
    }
  }

  // TODO(prod): при переходе стримера в офлайн — завершать активные розыгрыши этого стримера, отписывать чат (unregisterGiveaway), для безопасности
  private async setupGiveawayEventsSubscription() {
    // Сохраняем ссылку на колбэк для корректной отписки в onModuleDestroy
    // giveaway:* — winner-selected (нужен для отслеживания pending winners)
    this.giveawayWildcardCallback = (message: string) => {
      try {
        const data = JSON.parse(message);
        if (data.event === 'winner-selected' && data.giveawayId) {
          const twitchUserId = (data.payload as { twitchUserId?: string } | undefined)?.twitchUserId;
          if (twitchUserId) {
            if (!this.pendingWinnersByGiveaway.has(data.giveawayId)) {
              this.pendingWinnersByGiveaway.set(data.giveawayId, new Set());
            }
            this.pendingWinnersByGiveaway.get(data.giveawayId)!.add(twitchUserId);
          }
        }
      } catch { /* ignore */ }
    };
    await this.redisService.subscribe('giveaway:*', this.giveawayWildcardCallback);

    this.giveawayEventsCallback = (message: string) => {
      try {
        const data = JSON.parse(message);
        const { event, giveawayId, channelId } = data;

        switch (event) {
          case 'giveaway-started':
            if (channelId) {
              this.registerGiveaway(giveawayId, channelId);
            }
            break;
          case 'giveaway-ended':
            if (giveawayId) {
              this.invalidateGiveawayCache(giveawayId);
              this.unregisterGiveaway(giveawayId);
              this.pendingWinnersByGiveaway.delete(giveawayId);
            }
            break;
        }
      } catch (error) {
        console.error('Error handling giveaway event:', error);
      }
    };
    await this.redisService.subscribe('giveaway:events', this.giveawayEventsCallback);
  }

  private async loadActiveGiveaways() {
    const activeGiveawaysList = await this.prisma.giveaway.findMany({
      where: {
        status: 'ACTIVE',
      },
      include: {
        streamer: true,
        rules: true,
      },
    });

    for (const giveaway of activeGiveawaysList) {
      const channelId = giveaway.streamer.twitchChannelId;
      let set = this.activeGiveaways.get(channelId);
      if (!set) {
        set = new Set<string>();
        this.activeGiveaways.set(channelId, set);
      }
      set.add(giveaway.id);
    }
  }

  private async getGiveawayCached(giveawayId: string) {
    const cached = this.giveawayCache.get(giveawayId);
    if (cached && cached.expiresAt > Date.now()) return cached.giveaway;
    
    // Очищаем устаревшие записи и проверяем размер кеша
    this.cleanupGiveawayCache();
    
    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id: giveawayId },
      include: { streamer: true, rules: true },
    });
    if (giveaway) {
      this.giveawayCache.set(giveawayId, {
        giveaway,
        expiresAt: Date.now() + GIVEAWAY_CACHE_TTL_MS,
      });
    }
    return giveaway;
  }

  /** Очистка устаревших записей и ограничение размера кеша */
  private cleanupGiveawayCache(): void {
    const now = Date.now();
    
    // Удаляем устаревшие
    for (const [id, cached] of this.giveawayCache.entries()) {
      if (cached.expiresAt < now) {
        this.giveawayCache.delete(id);
      }
    }
    
    // Если кеш всё ещё превышает лимит, удаляем самые старые
    if (this.giveawayCache.size > GIVEAWAY_CACHE_MAX_SIZE) {
      const entries = [...this.giveawayCache.entries()]
        .sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      const toDelete = entries.slice(0, entries.length - GIVEAWAY_CACHE_MAX_SIZE);
      for (const [id] of toDelete) {
        this.giveawayCache.delete(id);
      }
    }
  }

  private invalidateGiveawayCache(giveawayId: string) {
    this.giveawayCache.delete(giveawayId);
  }

  /** Bull worker: process one chat message job (non-blocking for IRC).
   * concurrency=20 — чат на 50k+ зрителях генерирует сотни сообщений/сек; один воркер не вытянет. */
  @Process({ concurrency: 20 })
  async processChatMessage(job: Bull.Job<ChatMessageEvent>) {
    await this.handleChatMessage(job.data);
  }

  private async getOrCreateUserCached(twitchUserId: string, username: string): Promise<{ id: string }> {
    const cacheKey = `user:twitch:${twitchUserId}`;
    const cachedId = await this.redisService.get(cacheKey);
    if (cachedId) return { id: cachedId };
    // upsert is atomic: no TOCTOU between findUnique + create under concurrent chat messages
    const user = await this.prisma.user.upsert({
      where: { twitchUserId },
      create: { twitchUserId, twitchUsername: username },
      update: {},
      select: { id: true },
    });
    await this.redisService.set(cacheKey, user.id, USER_CACHE_TTL_SEC);
    return user;
  }

  async handleChatMessage(event: ChatMessageEvent): Promise<void> {
    const { userId, username, message, channelId } = event;
    const giveawayIds = this.activeGiveaways.get(channelId);

    if (!giveawayIds || giveawayIds.size === 0) {
      return;
    }

    const user = await this.getOrCreateUserCached(userId, username);

    const streamerPayloads: { eligible?: boolean; alreadyParticipated?: boolean }[] = [];
    const collectForStreamer = (p: { eligible?: boolean; alreadyParticipated?: boolean }) => streamerPayloads.push(p);

    await Promise.all(
      [...giveawayIds].map((giveawayId) =>
        this.processChatMessageForGiveaway(giveawayId, event, user.id, collectForStreamer),
      ),
    );

    if (streamerPayloads.length > 0) {
      const firstGiveawayId = [...giveawayIds][0];
      const giveaway = await this.getGiveawayCached(firstGiveawayId);
      if (giveaway?.streamerId) {
        const combined: StreamerChatMessagePayload = {
          userId: user.id,
          username: event.username,
          message: event.message,
          timestamp: event.timestamp || new Date(),
          eligible: streamerPayloads.some((p) => p.eligible || p.alreadyParticipated),
          alreadyParticipated: streamerPayloads.some((p) => p.alreadyParticipated),
          ...this.pickRichChatFields(event),
        };
        this.websocketGateway.emitChatMessageToStreamerOnly(giveaway.streamerId, combined);
      }
    }
  }

  private async processChatMessageForGiveaway(
    giveawayId: string,
    event: ChatMessageEvent,
    userId: string,
    collectForStreamer?: (payload: { eligible?: boolean; alreadyParticipated?: boolean }) => void,
  ): Promise<void> {
    const { userId: twitchUserId, username, message, timestamp } = event;
    const ts = timestamp || new Date();

    // DB-запрос только если у этого розыгрыша есть победитель, ожидающий ответа в чате
    if (this.pendingWinnersByGiveaway.get(giveawayId)?.has(twitchUserId)) {
      const responded = await this.winnersService.respondByChatMessage(giveawayId, twitchUserId, message, username, ts);
      if (responded) {
        // Победитель уже ответил — убираем из pending, чтобы больше не делать DB-запросы
        this.pendingWinnersByGiveaway.get(giveawayId)?.delete(twitchUserId);
      }
    }

    const giveaway = await this.getGiveawayCached(giveawayId);

    if (!giveaway) {
      return;
    }

    if (giveaway.status !== 'ACTIVE') {
      await this.emitChatMessage(
        giveawayId,
        undefined,
        {
          userId,
          username,
          message,
          timestamp: ts,
        },
        event,
      );
      collectForStreamer?.({});
      return;
    }

    this.pushChatMessageToBuffer({
      userId,
      giveawayId,
      twitchUserId,
      twitchUsername: username,
      message,
      channelId: event.channelId,
      timestamp: ts,
    });

    const settingsEarly = (giveaway.settings as Record<string, unknown>) || {};
    const entryEarly =
      typeof settingsEarly.entryMode === 'string' ? settingsEarly.entryMode.trim().toLowerCase() : '';
    if (entryEarly === 'channel_points') {
      const fromPoints = await this.participantRegistration.hasParticipated(giveawayId, twitchUserId);
      await this.emitChatMessage(
        giveawayId,
        undefined,
        {
          userId,
          username,
          message,
          timestamp: new Date(),
          isParticipant: fromPoints,
          alreadyParticipated: fromPoints,
        },
        event,
      );
      collectForStreamer?.(fromPoints ? { alreadyParticipated: true } : {});
      return;
    }

    // Быстрая проверка участия через bitmap (Fast Path)
    const hasParticipated = await this.participantRegistration.hasParticipated(giveawayId, twitchUserId);

    if (hasParticipated) {
      await this.emitChatMessage(
        giveawayId,
        undefined,
        {
          userId,
          username,
          message,
          timestamp: new Date(),
          isParticipant: false,
          alreadyParticipated: true,
        },
        event,
      );
      collectForStreamer?.({ alreadyParticipated: true });
      return;
    }

    // Проверка ключевого слова
    const settings = (giveaway.settings as Record<string, unknown>) || {};
    const entryMode = typeof settings.entryMode === 'string' ? settings.entryMode.trim().toLowerCase() : '';
    const keyword = typeof settings.keyword === 'string' ? settings.keyword.trim() : '';

    const isAnyMessageMode = entryMode === 'any_message' || entryMode === 'anymessage' || keyword === '';
    const messageMatchesKeyword =
      isAnyMessageMode ||
      (keyword.length > 0 && messageMatchesKeywordAsWhole(keyword, message));

    if (!messageMatchesKeyword) {
      await this.emitChatMessage(
        giveawayId,
        undefined,
        {
          userId,
          username,
          message,
          timestamp: new Date(),
          isParticipant: false,
          eligible: false,
          rejectionReason: `Напишите в чат: ${keyword || '+'}`,
        },
        event,
      );
      collectForStreamer?.({ eligible: false });
      return;
    }

    // ============================================================================
    // Fast Path: Розыгрыш БЕЗ правил
    // ============================================================================
    if (!giveaway.rules) {
      const { registered } = await this.participantRegistration.registerParticipantFastPath(
        giveawayId,
        userId,
        twitchUserId,
        username,
        message,
        true, // eligible by default
      );

      if (registered) {
        await this.emitChatMessage(
          giveawayId,
          undefined,
          {
            userId,
            username,
            message,
            timestamp: new Date(),
            isParticipant: true,
            eligible: true,
          },
          event,
        );
        collectForStreamer?.({ eligible: true });

        // Уведомление о новом участнике (будет батчиться в WebSocket Gateway)
        await this.notifyParticipantJoinedFast(giveawayId, {
          userId,
          twitchUserId,
          twitchUsername: username,
          isEligible: true,
        });
      }

      return;
    }

    // ============================================================================
    // Slow Path: Розыгрыш С правилами (асинхронная валидация)
    // ============================================================================
    const streamer = await this.prisma.streamer.findUnique({
      where: { id: giveaway.streamerId },
    });

    if (!streamer) {
      throw new Error(`Streamer not found for giveaway ${giveawayId}`);
    }

    // Добавляем в очередь на валидацию (provisionally регистрируем как not eligible)
    const { queued } = await this.participantValidation.queueParticipantValidation(
      giveawayId,
      userId,
      twitchUserId,
      username,
      message,
      event.channelId,
      giveaway.streamerId,
      this.cryptoService.decrypt(streamer.accessToken),
      giveaway.rules as GiveawayRule,
    );

    if (queued) {
      // Уведомляем, что участник добавлен (но eligibility будет проверена асинхронно)
      await this.emitChatMessage(
        giveawayId,
        undefined,
        {
          userId,
          username,
          message,
          timestamp: new Date(),
          isParticipant: true,
          eligible: undefined, // Pending validation
          rejectionReason: 'Проверяем правила участия...',
        },
        event,
      );
      collectForStreamer?.({ eligible: undefined });

      // Временное уведомление (будет обновлено после валидации)
      await this.notifyParticipantJoinedFast(giveawayId, {
        userId,
        twitchUserId,
        twitchUsername: username,
        isEligible: false, // Provisionally not eligible
      });
    }
  }

  private pickRichChatFields(event: ChatMessageEvent): Partial<StreamerChatMessagePayload> {
    const out: Partial<StreamerChatMessagePayload> = {};
    if (event.userColor != null && event.userColor !== '') {
      out.userColor = event.userColor;
    }
    if (event.badges?.length) {
      out.badges = event.badges;
    }
    if (event.messageParts?.length) {
      out.messageParts = event.messageParts;
    }
    return out;
  }

  private async emitChatMessage(
    giveawayId: string,
    streamerId: string | undefined,
    chatData: Omit<StreamerChatMessagePayload, 'userColor' | 'badges' | 'messageParts' | 'giveawayId'>,
    sourceEvent?: ChatMessageEvent,
  ) {
    const merged: StreamerChatMessagePayload = {
      ...chatData,
      ...(sourceEvent ? this.pickRichChatFields(sourceEvent) : {}),
    };
    await this.websocketGateway.emitChatMessage(giveawayId, merged, streamerId);
  }

  /**
   * Быстрое уведомление о новом участнике (Fast Path)
   * Уведомления будут батчиться на уровне WebSocket Gateway
   */
  private async notifyParticipantJoinedFast(
    giveawayId: string,
    participant: {
      userId: string;
      twitchUserId: string;
      twitchUsername: string;
      isEligible: boolean;
    },
  ) {
    await this.redisService.publish(
      'giveaway:*',
      JSON.stringify({
        event: 'participant-joined',
        giveawayId,
        payload: participant,
      }),
    );

    // Обновляем счетчик из Redis (быстро, без DB запроса)
    const count = await this.participantsService.getEligibleCountFromRedis(giveawayId);
    const giveaway = await this.getGiveawayCached(giveawayId);
    
    if (giveaway?.streamerId) {
      await this.redisService.publish(
        'giveaway:*',
        JSON.stringify({
          event: 'participant-count',
          giveawayId,
          streamerId: giveaway.streamerId,
          payload: { count },
        }),
      );
    }
  }

  async registerGiveaway(giveawayId: string, channelId: string): Promise<void> {
    let set = this.activeGiveaways.get(channelId);
    if (!set) {
      set = new Set<string>();
      this.activeGiveaways.set(channelId, set);
    }
    set.add(giveawayId);
  }

  async unregisterGiveaway(giveawayId: string): Promise<void> {
    for (const [channelId, set] of this.activeGiveaways.entries()) {
      set.delete(giveawayId);
      if (set.size === 0) {
        this.activeGiveaways.delete(channelId);
      }
    }
  }
}
