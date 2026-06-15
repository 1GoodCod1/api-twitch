import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { messageMatchesKeywordAsWhole } from '../twitch-chat/chat-keyword.util.js';
import type { ChatMessageEvent } from '../twitch-chat/chat-message-event.types.js';
import { PublicGiveawayRuntimeService } from './public-giveaway-runtime.service.js';
import { PublicGiveawayService } from './public-giveaway.service.js';
import { PublicGiveawayMetricsService, type RegSource } from './public-giveaway-metrics.service.js';
import { PromService } from '../metrics/prom.service.js';
import { PUBG_KEYS, PUBG_MEMBER_SEP, PUBG_REDIS_CHANNELS, PUBG_TTL_SEC } from './public-giveaway.constants.js';

const PUBLISH_FLUSH_MS = 250;
const PUBLISH_BATCH_MAX = 200;

interface BufferedParticipant {
  twitchUserId: string;
  username: string;
}

@Injectable()
export class PublicGiveawayChatProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PublicGiveawayChatProcessor.name);
  private readonly joinBuffer = new Map<string, BufferedParticipant[]>();
  private readonly latestCount = new Map<string, number>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly runtime: PublicGiveawayRuntimeService,
    private readonly redis: RedisService,
    private readonly giveawayService: PublicGiveawayService,
    private readonly metrics: PublicGiveawayMetricsService,
    private readonly prom: PromService,
  ) {}

  onModuleInit(): void {
    this.flushTimer = setInterval(() => void this.flushAll(), PUBLISH_FLUSH_MS);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushAll();
    this.joinBuffer.clear();
    this.latestCount.clear();
  }

  async handleChatMessage(event: ChatMessageEvent, source: RegSource = 'eventsub'): Promise<void> {
    const activeIds = this.runtime.getActiveIdsForChannel(event.channelId);
    const responseIds = this.runtime.getAwaitingResponseIdsForChannel(event.channelId);
    if ((!activeIds || activeIds.size === 0) && responseIds.size === 0) return;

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

    this.metrics.received(source);
    await Promise.all([...activeIds].map((id) => this.registerForGiveaway(id, event, source)));
  }

  private async registerForGiveaway(
    id: string,
    event: ChatMessageEvent,
    source: RegSource,
  ): Promise<void> {
    if (this.runtime.isRegisteredLocally(id, event.userId)) {
      this.prom.incDuplicate(source);
      return;
    }

    const meta = this.runtime.getMeta(id);
    if (!meta) return;
    const matched =
      meta.anyMessage || meta.keywords.some((kw) => messageMatchesKeywordAsWhole(kw, event.message));
    if (!matched) return;
    this.prom.incMatched(source);

    const member = `${event.userId}${PUBG_MEMBER_SEP}${event.username}`;
    const t0 = process.hrtime.bigint();
    const newCount = Number(
      await this.redis.evalScript(
        'pubg-register',
        [PUBG_KEYS.ids(id), PUBG_KEYS.names(id)],
        [event.userId, member, PUBG_TTL_SEC],
      ),
    );
    this.prom.observeRegisterDuration(source, Number(process.hrtime.bigint() - t0) / 1e9);
    this.runtime.markRegisteredLocally(id, event.userId);
    if (newCount <= 0) {
      this.prom.incDuplicate(source);
      return;
    }
    this.metrics.registered(source);

    const buf = this.joinBuffer.get(id);
    if (buf) buf.push({ twitchUserId: event.userId, username: event.username });
    else this.joinBuffer.set(id, [{ twitchUserId: event.userId, username: event.username }]);
    this.latestCount.set(id, newCount);

    if ((this.joinBuffer.get(id)?.length ?? 0) >= PUBLISH_BATCH_MAX) {
      await this.flush(id);
    }
  }

  private async flushAll(): Promise<void> {
    await Promise.all([...this.joinBuffer.keys()].map((id) => this.flush(id)));
  }

  private async flush(id: string): Promise<void> {
    const participants = this.joinBuffer.get(id);
    if (!participants || participants.length === 0) return;
    this.joinBuffer.set(id, []);
    const count = this.latestCount.get(id) ?? participants.length;
    try {
      await this.redis.publish(
        PUBG_REDIS_CHANNELS.ws,
        JSON.stringify({ event: 'participants-joined', id, payload: participants, count }),
      );
    } catch (err) {
      this.logger.warn(
        `participants-joined publish failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
