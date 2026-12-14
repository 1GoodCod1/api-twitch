import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { ParticipantsService } from '../participants/participants.service.js';
import { ParticipantRegistrationService } from '../participants/participant-registration.service.js';
import { WebsocketGateway } from '../websocket/websocket.gateway.js';
import { WinnersService } from '../winners/winners.service.js';
import type { StreamerChatMessagePayload } from '../websocket/websocket-events.types.js';
import { USER_CACHE_TTL_SEC } from './twitch-chat.constants.js';
import { GIVEAWAY_REDIS_CHANNELS } from './giveaway-redis.constants.js';
import type { ChatMessageEvent } from './chat-message-event.types.js';
import { ChatMessageArchiveService } from './chat-message-archive.service.js';
import { GiveawayChatRuntimeService } from './giveaway-chat-runtime.service.js';
import { StreamerBlockedUsersService } from '../streamer-blocked-users/streamer-blocked-users.service.js';
import { messageMatchesKeywordAsWhole } from './chat-keyword.util.js';
import { RulesEngineService } from '../rules-engine/rules-engine.service.js';
import type { RuleEvaluationResult } from '../rules-engine/rules-engine.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { ViewerStatsService, extractTelegramHandle } from '../rules-engine/viewer-stats.service.js';
import {
  getChatEntryModeNormalized,
  getChatKeywordTrimmed,
  isAnyMessageChatEntry,
  isChannelPointsChatEntry,
} from './giveaway-settings-chat.util.js';

/** Итог по одному розыгрышу для общего сообщения в чате стримера. */
type StreamerCollect = {
  eligible?: boolean;
  alreadyParticipated?: boolean;
  giveawayId?: string;
  rejection?: string;
};

@Injectable()
export class TwitchChatMessageProcessorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly participantsService: ParticipantsService,
    private readonly participantRegistration: ParticipantRegistrationService,
    private readonly websocketGateway: WebsocketGateway,
    private readonly winnersService: WinnersService,
    private readonly archive: ChatMessageArchiveService,
    private readonly runtime: GiveawayChatRuntimeService,
    private readonly blockedUsers: StreamerBlockedUsersService,
    private readonly rulesEngine: RulesEngineService,
    private readonly crypto: CryptoService,
    private readonly viewerStats: ViewerStatsService,
  ) {}

  async handleChatMessage(event: ChatMessageEvent): Promise<void> {
    const { userId, username, message, channelId } = event;
    // Сообщения и watchtime зрителя на канале — для правил (до проверки правил, чтобы это сообщение тоже считалось)
    await this.viewerStats.track(channelId, userId).catch(() => undefined);
    // «!тг @ник» — привязать Telegram к этому зрителю (в любой момент, не только во время розыгрыша)
    const telegram = extractTelegramHandle(message);
    if (telegram)
      await this.viewerStats.bindTelegram(channelId, userId, telegram).catch(() => undefined);
    const giveawayIds = this.runtime.getActiveGiveawayIdsForChannel(channelId);

    if (!giveawayIds || giveawayIds.size === 0) {
      return;
    }

    const user = await this.getOrCreateUserCached(userId, username);

    const streamerPayloads: StreamerCollect[] = [];
    const collectForStreamer = (p: StreamerCollect) => streamerPayloads.push(p);

    await Promise.all(
      [...giveawayIds].map((giveawayId) =>
        this.processChatMessageForGiveaway(giveawayId, event, user.id, collectForStreamer),
      ),
    );

    if (streamerPayloads.length > 0) {
      const firstGiveawayId = [...giveawayIds][0];
      const giveaway = await this.runtime.getGiveawayCached(firstGiveawayId);
      if (giveaway?.streamerId) {
        const combined: StreamerChatMessagePayload = {
          userId: user.id,
          username: event.username,
          message: event.message,
          timestamp: event.timestamp || new Date(),
          eligible: streamerPayloads.some((p) => p.eligible || p.alreadyParticipated),
          alreadyParticipated: streamerPayloads.some((p) => p.alreadyParticipated),
          // Не прошёл правила — по каждому розыгрышу своя причина (два розыгрыша не смешиваются)
          rejections: streamerPayloads
            .filter((p) => p.rejection && p.giveawayId)
            .map((p) => ({ giveawayId: p.giveawayId as string, reason: p.rejection as string })),
          ...this.pickRichChatFields(event),
        };
        this.websocketGateway.emitChatMessageToStreamerOnly(giveaway.streamerId, combined);
      }
    }
  }

  private async getOrCreateUserCached(
    twitchUserId: string,
    username: string,
  ): Promise<{ id: string }> {
    const cacheKey = `user:twitch:${twitchUserId}`;
    const cachedId = await this.redisService.get(cacheKey);
    if (cachedId) return { id: cachedId };

    const user = await this.prisma.user.upsert({
      where: { twitchUserId },
      create: { twitchUserId, twitchUsername: username },
      update: {},
      select: { id: true },
    });
    await this.redisService.set(cacheKey, user.id, USER_CACHE_TTL_SEC);
    return user;
  }

  private async processChatMessageForGiveaway(
    giveawayId: string,
    event: ChatMessageEvent,
    userId: string,
    collectForStreamer?: (payload: StreamerCollect) => void,
  ): Promise<void> {
    const { userId: twitchUserId, username, message, timestamp } = event;
    const ts = timestamp || new Date();

    if (this.runtime.isWinnerAwaitingChatResponse(giveawayId, twitchUserId)) {
      await this.winnersService.respondByChatMessage(
        giveawayId,
        twitchUserId,
        message,
        username,
        ts,
      );
    }

    const giveaway = await this.runtime.getGiveawayCached(giveawayId);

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

    // В архив — все сообщения, и заблокированных тоже: после перезагрузки стример их видит
    this.archive.pushChatMessageToBuffer({
      userId,
      giveawayId,
      twitchUserId,
      twitchUsername: username,
      message,
      channelId: event.channelId,
      timestamp: ts,
    });

    // Глобальный блок-лист стримера: заблокированный юзер не участвует ни в одном
    // его розыгрыше (ни сейчас, ни в будущем). Сообщение всё ещё показываем в
    // чат-логе стримера со статусом «Не участвует» — пусть видит активность.
    // Свой чёрный список или общий (если стример включил порог в сети)
    const entryBlock = await this.blockedUsers.entryBlock(giveaway.streamerId, twitchUserId);
    if (entryBlock) {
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
          rejectionReason:
            entryBlock.kind === 'own'
              ? 'Заблокирован стримером'
              : `В общем чёрном списке у ${entryBlock.channels} каналов`,
        },
        event,
      );
      collectForStreamer?.({ eligible: false, giveawayId, rejection: 'Заблокирован стримером' });
      if (
        await this.participantsService.markRejected(
          giveawayId,
          twitchUserId,
          'Заблокирован стримером',
        )
      ) {
        await this.publishCounts(giveawayId);
      }
      return;
    }

    if (isChannelPointsChatEntry(giveaway.settings)) {
      const fromPoints = await this.participantRegistration.hasParticipated(
        giveawayId,
        twitchUserId,
      );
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

    const hasParticipated = await this.participantRegistration.hasParticipated(
      giveawayId,
      twitchUserId,
    );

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

    const entryMode = getChatEntryModeNormalized(giveaway.settings);
    const keyword = getChatKeywordTrimmed(giveaway.settings);

    const isAnyMessageMode = isAnyMessageChatEntry(entryMode, keyword);
    const messageMatchesKeyword =
      isAnyMessageMode || (keyword.length > 0 && messageMatchesKeywordAsWhole(keyword, message));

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

    // Правила: сначала проверка, потом регистрация. Не прошёл — не регистрируем, стример видит причину.
    // Следующее сообщение с ключевым словом проверяется заново (сообщения / watchtime могут добраться).
    if (giveaway.rules) {
      const verdict = await this.checkRules(giveawayId, giveaway, twitchUserId, username);
      if (verdict && !verdict.eligible) {
        const reason = verdict.rejectionReason ?? 'Не подходит по правилам';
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
            rejectionReason: reason,
          },
          event,
        );
        collectForStreamer?.({ eligible: false, giveawayId, rejection: reason });
        // «Не прошли проверку»: каждый зритель один раз, пока не пройдёт
        if (await this.participantsService.markRejected(giveawayId, twitchUserId, reason)) {
          await this.publishCounts(giveawayId);
        }
        return;
      }
    }

    // Scale-independent registration: chat join NEVER calls Helix API. Everyone is registered
    // as eligible up-front; rules (follow / sub / account-age / etc.) are verified at draw-time
    // in SelectWinnerUseCase.pickAndVerifyWinner — only against the few candidates that are
    // actually being considered as winners. This decouples join throughput from the Helix
    // 800/min budget, so 50k+ online giveaways with rules don't queue or rate-limit.
    const { registered } = await this.participantRegistration.registerParticipantFastPath(
      giveawayId,
      userId,
      twitchUserId,
      username,
      message,
      true,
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
      // Раньше не проходил, теперь прошёл — из «не прошли» убираем (счётчики уйдут ниже)
      await this.participantsService.clearRejected(giveawayId, twitchUserId).catch(() => false);

      await this.notifyParticipantJoinedFast(giveawayId, {
        userId,
        twitchUserId,
        twitchUsername: username,
        isEligible: true,
      });
    }
  }

  /**
   * Проверка правил перед регистрацией. null — проверить нечем (нет токена / Twitch не ответил):
   * тогда регистрируем как раньше, правила всё равно перепроверятся на розыгрыше.
   */
  private async checkRules(
    giveawayId: string,
    giveaway: NonNullable<Awaited<ReturnType<GiveawayChatRuntimeService['getGiveawayCached']>>>,
    twitchUserId: string,
    username: string,
  ): Promise<RuleEvaluationResult | null> {
    if (!giveaway.rules || !giveaway.streamer?.accessToken) return null;
    try {
      const accessToken = this.crypto.decrypt(giveaway.streamer.accessToken);
      return await this.rulesEngine.evaluateRules(
        giveawayId,
        { twitchUserId, twitchUsername: username },
        giveaway.rules,
        accessToken,
        giveaway.streamer.twitchChannelId ?? '',
      );
    } catch {
      return null;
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
    chatData: Omit<
      StreamerChatMessagePayload,
      'userColor' | 'badges' | 'messageParts' | 'giveawayId'
    >,
    sourceEvent?: ChatMessageEvent,
  ): Promise<void> {
    const merged: StreamerChatMessagePayload = {
      ...chatData,
      ...(sourceEvent ? this.pickRichChatFields(sourceEvent) : {}),
    };
    await this.websocketGateway.emitChatMessage(giveawayId, merged, streamerId);
  }

  private async notifyParticipantJoinedFast(
    giveawayId: string,
    participant: {
      userId: string;
      twitchUserId: string;
      twitchUsername: string;
      isEligible: boolean;
    },
  ): Promise<void> {
    await this.redisService.publish(
      GIVEAWAY_REDIS_CHANNELS.wildcard,
      JSON.stringify({
        event: 'participant-joined',
        giveawayId,
        payload: participant,
      }),
    );

    await this.publishCounts(giveawayId);
  }

  /** Счётчики розыгрыша в панель: в пуле, вошло, не прошли проверку */
  private async publishCounts(giveawayId: string): Promise<void> {
    const [eligible, joined, rejected, giveaway] = await Promise.all([
      this.participantsService.getEligibleCountFromRedis(giveawayId),
      this.participantsService.getOrInitJoinedCount(giveawayId),
      this.participantsService.getRejectedCount(giveawayId),
      this.runtime.getGiveawayCached(giveawayId),
    ]);
    if (giveaway?.streamerId) {
      await this.redisService.publish(
        GIVEAWAY_REDIS_CHANNELS.wildcard,
        JSON.stringify({
          event: 'participant-count',
          giveawayId,
          streamerId: giveaway.streamerId,
          payload: { count: eligible, eligible, joined, rejected },
        }),
      );
    }
  }
}
