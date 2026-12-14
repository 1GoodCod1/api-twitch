import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { messageMatchesKeywordAsWhole } from '../twitch-chat/chat-keyword.util.js';
import type { ChatMessageEvent } from '../twitch-chat/chat-message-event.types.js';
import { PublicGiveawayRuntimeService } from './public-giveaway-runtime.service.js';
import { PublicGiveawayService } from './public-giveaway.service.js';
import { PublicGiveawayMetricsService, type RegSource } from './public-giveaway-metrics.service.js';
import { PromService } from '../metrics/prom.service.js';
import {
  PUBG_KEYS,
  PUBG_MEMBER_SEP,
  PUBG_REDIS_CHANNELS,
  PUBG_TTL_SEC,
} from './public-giveaway.constants.js';

const PUBLISH_FLUSH_MS = 80;
const REGISTRATION_BATCH_MAX = 100;

interface BufferedParticipant {
  twitchUserId: string;
  username: string;
}

interface RegistrationBatch {
  userId: string;
  member: string;
  event: ChatMessageEvent;
  source: RegSource;
}

@Injectable()
export class PublicGiveawayChatProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PublicGiveawayChatProcessor.name);
  private readonly regBuffer = new Map<string, RegistrationBatch[]>();
  private readonly joinBuffer = new Map<string, BufferedParticipant[]>();
  private readonly statsBuffer = new Map<string, { messages: number; duplicates: number }>();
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
    this.regBuffer.clear();
    this.joinBuffer.clear();
    this.statsBuffer.clear();
    this.latestCount.clear();
  }

  // ОТКЛЮЧЕНО: Теперь чат обрабатывает Go Worker!
  // Раскомментируйте строку ниже, если хотите вернуть сбор на Node.js
  // @OnEvent('chat.message')
  async handleChatMessage(event: ChatMessageEvent, source: RegSource = 'eventsub'): Promise<void> {
    const activeIds = this.runtime.getActiveIdsForChannel(event.channelId);
    let responseIds = this.runtime.getAwaitingResponseIdsForChannel(event.channelId);
    if (!responseIds || responseIds.size === 0) {
      responseIds = new Set<string>();
      for (const id of this.runtime['awaitingResponseIds'] ?? []) {
        if (
          this.runtime.isWinnerAwaitingChatResponse(id, event.userId) ||
          (event.username &&
            this.runtime.isWinnerAwaitingChatResponse(id, event.username.toLowerCase()))
        ) {
          responseIds.add(id);
        }
      }
    }

    if (responseIds.size > 0) {
      await Promise.all(
        [...responseIds].map((id) =>
          this.runtime.isWinnerAwaitingChatResponse(id, event.userId) ||
          (event.username &&
            this.runtime.isWinnerAwaitingChatResponse(id, event.username.toLowerCase()))
            ? this.giveawayService.appendWinnerChatResponse(id, event)
            : undefined,
        ),
      );
    }

    if (!activeIds || activeIds.size === 0) return;

    // Если активен Go Worker, он сам собирает участников из IRC на горячем сокете.
    // Node.js IRC в этом случае обрабатывает только ответы победителей выше, не дублируя батчи.
    const goWorkerActive = this.runtime.isGoWorkerActive();
    if (source === 'irc' && goWorkerActive) return;

    this.metrics.received(source);
    await Promise.all(
      [...activeIds].map((id) => {
        if (!goWorkerActive) {
          const stats = this.statsBuffer.get(id) ?? { messages: 0, duplicates: 0 };
          stats.messages++;
          this.statsBuffer.set(id, stats);
        }
        return this.bufferRegistration(id, event, source);
      }),
    );
  }

  private async bufferRegistration(
    id: string,
    event: ChatMessageEvent,
    source: RegSource,
  ): Promise<void> {
    const meta = this.runtime.getMeta(id);
    if (!meta) return;

    if (!meta.anyMessage) {
      if (!meta.keywords.some((kw) => messageMatchesKeywordAsWhole(kw, event.message))) return;
    }

    const goWorkerActive = this.runtime.isGoWorkerActive();

    if (this.runtime.isRegisteredLocally(id, event.userId)) {
      if (!goWorkerActive) {
        const stats = this.statsBuffer.get(id) ?? { messages: 0, duplicates: 0 };
        stats.duplicates++;
        this.statsBuffer.set(id, stats);
      }
      this.prom.incDuplicate(source);
      return;
    }

    this.prom.incMatched(source);

    const member = `${event.userId}${PUBG_MEMBER_SEP}${event.username}`;
    this.runtime.markRegisteredLocally(id, event.userId);

    const buf = this.regBuffer.get(id) ?? [];
    buf.push({ userId: event.userId, member, event, source });
    this.regBuffer.set(id, buf);

    if (buf.length >= REGISTRATION_BATCH_MAX) {
      await this.flushRegistrations(id);
    }
  }

  private async flushAll(): Promise<void> {
    await Promise.all(
      [...new Set([...this.regBuffer.keys(), ...this.statsBuffer.keys()])].map((id) =>
        this.flushRegistrations(id),
      ),
    );
    await Promise.all([...this.joinBuffer.keys()].map((id) => this.flushPubSub(id)));
  }

  private async flushRegistrations(id: string): Promise<void> {
    const batches = this.regBuffer.get(id);
    const stats = this.statsBuffer.get(id);
    if (
      (!batches || batches.length === 0) &&
      (!stats || (stats.messages === 0 && stats.duplicates === 0))
    )
      return;

    this.regBuffer.set(id, []);
    this.statsBuffer.set(id, { messages: 0, duplicates: 0 });

    if (stats && (stats.messages > 0 || stats.duplicates > 0)) {
      void this.redis
        .getClient()
        .multi()
        .hincrby(PUBG_KEYS.stats(id), 'messages', stats.messages)
        .hincrby(PUBG_KEYS.stats(id), 'duplicates', stats.duplicates)
        .expire(PUBG_KEYS.stats(id), PUBG_TTL_SEC)
        .exec()
        .catch((err) => this.logger.warn(`Failed to update stats for ${id}: ${err}`));
    }

    if (!batches || batches.length === 0) return;

    const t0 = process.hrtime.bigint();
    const args: (string | number)[] = [PUBG_TTL_SEC];
    for (const b of batches) {
      const joinedAt = b.event.timestamp ? new Date(b.event.timestamp).getTime() : Date.now();
      args.push(b.userId, b.member, String(joinedAt));
    }

    try {
      const rawResult = (await this.redis.evalScript(
        'pubg-register-batch',
        [PUBG_KEYS.ids(id), PUBG_KEYS.names(id), PUBG_KEYS.joined(id)],
        args,
      )) as [number, number[]];

      const newCount = Number(rawResult[0]);
      const addedFlags = rawResult[1];

      this.prom.observeRegisterDuration(
        batches[0].source,
        Number(process.hrtime.bigint() - t0) / 1e9,
      );

      if (newCount > 0) {
        this.latestCount.set(id, newCount);
      }

      // Populate joinBuffer for Pub/Sub and track stats
      const validBuf = this.joinBuffer.get(id) ?? [];
      let redisDuplicates = 0;

      for (let i = 0; i < batches.length; i++) {
        const b = batches[i];
        if (addedFlags[i] === 1) {
          validBuf.push({ twitchUserId: b.event.userId, username: b.event.username });
          const joinedAt = b.event.timestamp ? new Date(b.event.timestamp).getTime() : Date.now();
          void this.redis
            .getClient()
            .hsetnx(PUBG_KEYS.joined(id), b.userId, String(joinedAt))
            .catch(() => undefined);
          this.metrics.registered(b.source);
        } else {
          this.prom.incDuplicate(b.source);
          redisDuplicates++;
        }
      }

      if (validBuf.length > 0) {
        this.joinBuffer.set(id, validBuf);
        await this.flushPubSub(id);
      }

      if (redisDuplicates > 0 && !this.runtime.isGoWorkerActive()) {
        void this.redis
          .getClient()
          .hincrby(PUBG_KEYS.stats(id), 'duplicates', redisDuplicates)
          .catch(() => {});
      }
    } catch (err) {
      this.logger.error(
        `Batch registration failed for ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      for (const b of batches) {
        this.runtime.unmarkRegisteredLocally(id, b.userId);
      }
    }
  }

  private async flushPubSub(id: string): Promise<void> {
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
