import { Injectable } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { getBitmapOffset } from '../redis/redis-bitmap.util.js';
import { messageMatchesKeywordAsWhole } from '../twitch-chat/chat-keyword.util.js';
import type { ChatMessageEvent } from '../twitch-chat/chat-message-event.types.js';
import { PublicGiveawayRuntimeService } from './public-giveaway-runtime.service.js';
import { PublicGiveawayService } from './public-giveaway.service.js';
import { PUBG_KEYS, PUBG_MEMBER_SEP, PUBG_REDIS_CHANNELS, PUBG_TTL_SEC } from './public-giveaway.constants.js';

/**
 * Горячий путь публичных розыгрышей: тот же принцип, что и основной процессор,
 * но без Postgres, архива чата, blocked-листа и правил. Только дедуп через Lua-bitmap
 * и публикация ника в Redis для WS. Вызывается из Bull-воркера параллельно основному.
 */
@Injectable()
export class PublicGiveawayChatProcessor {
  constructor(
    private readonly runtime: PublicGiveawayRuntimeService,
    private readonly redis: RedisService,
    private readonly giveawayService: PublicGiveawayService,
  ) {}

  async handleChatMessage(event: ChatMessageEvent): Promise<void> {
    const activeIds = this.runtime.getActiveIdsForChannel(event.channelId);
    const responseIds = this.runtime.getAwaitingResponseIdsForChannel(event.channelId);
    if ((!activeIds || activeIds.size === 0) && responseIds.size === 0) return;

    // Ответ победителя в чате — до регистрации участников.
    if (responseIds.size > 0) {
      await Promise.all(
        [...responseIds].map((id) =>
          this.runtime.isWinnerAwaitingChatResponse(id, event.userId)
            ? this.giveawayService.appendWinnerChatResponse(id, event)
            : undefined,
        ),
      );
    }

    if (!activeIds || activeIds.size === 0) return;

    await Promise.all(
      [...activeIds].map((id) => this.registerForGiveaway(id, event)),
    );
  }

  private async registerForGiveaway(id: string, event: ChatMessageEvent): Promise<void> {
    if (this.runtime.isRegisteredLocally(id, event.userId)) return;

    const meta = this.runtime.getMeta(id);
    if (!meta) return;
    const matched =
      meta.anyMessage || meta.keywords.some((kw) => messageMatchesKeywordAsWhole(kw, event.message));
    if (!matched) return;

    const offset = getBitmapOffset(event.userId);
    const member = `${event.userId}${PUBG_MEMBER_SEP}${event.username}`;
    const newCount = Number(
      await this.redis.evalScript(
        'pubg-register',
        [PUBG_KEYS.bitmap(id), PUBG_KEYS.names(id)],
        [offset, member, PUBG_TTL_SEC],
      ),
    );
    // newCount === 0 — зритель уже был в Redis (напр. после рестарта инстанса).
    // Помечаем локально в обоих случаях, чтобы прогреть кэш и не ходить в Redis снова.
    this.runtime.markRegisteredLocally(id, event.userId);
    if (newCount <= 0) return;

    await this.redis.publish(
      PUBG_REDIS_CHANNELS.ws,
      JSON.stringify({
        event: 'participant-joined',
        id,
        payload: { twitchUserId: event.userId, username: event.username },
        count: newCount,
      }),
    );
  }
}
