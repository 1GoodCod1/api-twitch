import { Injectable } from '@nestjs/common';
import { GiveawayRule } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { ParticipantsService } from '../participants/participants.service.js';
import { ParticipantRegistrationService } from '../participants/participant-registration.service.js';
import { ParticipantValidationService } from '../participants/participant-validation.service.js';
import { WebsocketGateway } from '../websocket/websocket.gateway.js';
import { WinnersService } from '../winners/winners.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import type { StreamerChatMessagePayload } from '../websocket/websocket-events.types.js';
import { USER_CACHE_TTL_SEC } from './twitch-chat.constants.js';
import { GIVEAWAY_REDIS_CHANNELS } from './giveaway-redis.constants.js';
import type { ChatMessageEvent } from './chat-message-event.types.js';
import { ChatMessageArchiveService } from './chat-message-archive.service.js';
import { GiveawayChatRuntimeService } from './giveaway-chat-runtime.service.js';
import { StreamerBlockedUsersService } from '../streamer-blocked-users/streamer-blocked-users.service.js';
import { messageMatchesKeywordAsWhole } from './chat-keyword.util.js';
import {
  getChatEntryModeNormalized,
  getChatKeywordTrimmed,
  isAnyMessageChatEntry,
  isChannelPointsChatEntry,
} from './giveaway-settings-chat.util.js';

@Injectable()
export class TwitchChatMessageProcessorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly participantsService: ParticipantsService,
    private readonly participantRegistration: ParticipantRegistrationService,
    private readonly participantValidation: ParticipantValidationService,
    private readonly websocketGateway: WebsocketGateway,
    private readonly winnersService: WinnersService,
    private readonly cryptoService: CryptoService,
    private readonly archive: ChatMessageArchiveService,
    private readonly runtime: GiveawayChatRuntimeService,
    private readonly blockedUsers: StreamerBlockedUsersService,
  ) {}

  async handleChatMessage(event: ChatMessageEvent): Promise<void> {
    const { userId, username, message, channelId } = event;
    const giveawayIds = this.runtime.getActiveGiveawayIdsForChannel(channelId);

    if (!giveawayIds || giveawayIds.size === 0) {
      return;
    }

    const user = await this.getOrCreateUserCached(userId, username);

    const streamerPayloads: { eligible?: boolean; alreadyParticipated?: boolean }[] = [];
    const collectForStreamer = (p: { eligible?: boolean; alreadyParticipated?: boolean }) =>
      streamerPayloads.push(p);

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
          ...this.pickRichChatFields(event),
        };
        this.websocketGateway.emitChatMessageToStreamerOnly(giveaway.streamerId, combined);
      }
    }
  }

  private async getOrCreateUserCached(twitchUserId: string, username: string): Promise<{ id: string }> {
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
    collectForStreamer?: (payload: { eligible?: boolean; alreadyParticipated?: boolean }) => void,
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

    // Глобальный блок-лист стримера: заблокированный юзер не участвует ни в одном
    // его розыгрыше (ни сейчас, ни в будущем). Сообщение всё ещё показываем в
    // чат-логе стримера со статусом «Не участвует» — пусть видит активность.
    if (await this.blockedUsers.isBlocked(giveaway.streamerId, twitchUserId)) {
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
          rejectionReason: 'Заблокирован стримером',
        },
        event,
      );
      collectForStreamer?.({ eligible: false });
      return;
    }

    this.archive.pushChatMessageToBuffer({
      userId,
      giveawayId,
      twitchUserId,
      twitchUsername: username,
      message,
      channelId: event.channelId,
      timestamp: ts,
    });

    if (isChannelPointsChatEntry(giveaway.settings)) {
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

    if (!giveaway.rules) {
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

        await this.notifyParticipantJoinedFast(giveawayId, {
          userId,
          twitchUserId,
          twitchUsername: username,
          isEligible: true,
        });
      }

      return;
    }

    const streamer = await this.prisma.streamer.findUnique({
      where: { id: giveaway.streamerId },
    });

    if (!streamer) {
      throw new Error(`Streamer not found for giveaway ${giveawayId}`);
    }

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
      ts,
    );

    if (queued) {
      await this.emitChatMessage(
        giveawayId,
        undefined,
        {
          userId,
          username,
          message,
          // Тот же ts передаём в job — чтобы после валидации chat-message-update
          // с тем же timestamp замёрджился на фронте с этим сообщением.
          timestamp: ts,
          isParticipant: true,
          eligible: undefined,
          rejectionReason: 'Проверяем правила участия...',
        },
        event,
      );
      collectForStreamer?.({ eligible: undefined });

      await this.notifyParticipantJoinedFast(giveawayId, {
        userId,
        twitchUserId,
        twitchUsername: username,
        isEligible: false,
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

    const count = await this.participantsService.getEligibleCountFromRedis(giveawayId);
    const giveaway = await this.runtime.getGiveawayCached(giveawayId);

    if (giveaway?.streamerId) {
      await this.redisService.publish(
        GIVEAWAY_REDIS_CHANNELS.wildcard,
        JSON.stringify({
          event: 'participant-count',
          giveawayId,
          streamerId: giveaway.streamerId,
          payload: { count },
        }),
      );
    }
  }
}
