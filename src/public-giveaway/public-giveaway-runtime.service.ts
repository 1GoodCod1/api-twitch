import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { PromService } from '../metrics/prom.service.js';
import {
  PUBG_KEYS,
  PUBG_REDIS_CHANNELS,
  type PublicGiveawayMeta,
  type PublicGiveawayRuntimeMeta,
} from './public-giveaway.constants.js';

@Injectable()
export class PublicGiveawayRuntimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PublicGiveawayRuntimeService.name);
  private readonly activeByChannel = new Map<string, Set<string>>();
  private readonly metaById = new Map<string, PublicGiveawayRuntimeMeta>();
  private readonly registeredByGiveaway = new Map<string, Set<string>>();
  private readonly pendingWinnersByGiveaway = new Map<string, Set<string>>();
  private readonly awaitingResponseIds = new Set<string>();
  private readonly channelIdByGiveaway = new Map<string, string>();
  private goWorkerActive = false;
  private eventsCallback?: (message: string) => void;
  private participantsTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly redis: RedisService,
    private readonly prom: PromService,
  ) {}

  isGoWorkerActive(): boolean {
    return this.goWorkerActive;
  }

  private syncActiveGauges(): void {
    this.prom.setActiveGiveaways(this.metaById.size);
    this.prom.setActiveChannels(this.activeByChannel.size);
  }

  private async pollParticipants(): Promise<void> {
    try {
      const alive = await this.redis.get(PUBG_KEYS.goWorkerAlive);
      this.goWorkerActive = alive === '1';
    } catch {
      /* ignore */
    }
    const ids = [...this.metaById.keys()];
    if (ids.length === 0) {
      this.prom.setParticipants(0);
      return;
    }
    try {
      const counts = await Promise.all(ids.map((id) => this.redis.scard(PUBG_KEYS.names(id))));
      this.prom.setParticipants(counts.reduce((a, b) => a + b, 0));
    } catch {
      /* транзиентная ошибка Redis — пропускаем окно */
    }
  }

  async onModuleInit(): Promise<void> {
    this.eventsCallback = (raw: string) => this.handleEvent(raw);
    await this.redis.subscribe(PUBG_REDIS_CHANNELS.events, this.eventsCallback);
    await this.loadActive();
    await this.loadAwaitingResponses();
    void this.pollParticipants();
    this.participantsTimer = setInterval(() => void this.pollParticipants(), 5000);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.participantsTimer) {
      clearInterval(this.participantsTimer);
      this.participantsTimer = null;
    }
    if (this.eventsCallback) {
      await this.redis.unsubscribe(PUBG_REDIS_CHANNELS.events, this.eventsCallback);
      this.eventsCallback = undefined;
    }
    this.activeByChannel.clear();
    this.metaById.clear();
    this.registeredByGiveaway.clear();
    this.pendingWinnersByGiveaway.clear();
    this.awaitingResponseIds.clear();
    this.channelIdByGiveaway.clear();
  }

  getActiveIdsForChannel(channelId: string): Set<string> | undefined {
    return this.activeByChannel.get(channelId);
  }

  getAwaitingResponseIdsForChannel(channelId: string): Set<string> {
    const out = new Set<string>();
    for (const id of this.awaitingResponseIds) {
      if (this.channelIdByGiveaway.get(id) === channelId) out.add(id);
    }
    return out;
  }

  setAwaitingChatWinners(
    giveawayId: string,
    channelId: string,
    twitchUserIds: readonly string[],
  ): void {
    const s = new Set(twitchUserIds.filter(Boolean));
    if (s.size === 0) {
      this.pendingWinnersByGiveaway.delete(giveawayId);
      this.awaitingResponseIds.delete(giveawayId);
      this.channelIdByGiveaway.delete(giveawayId);
    } else {
      this.pendingWinnersByGiveaway.set(giveawayId, s);
      this.awaitingResponseIds.add(giveawayId);
      this.channelIdByGiveaway.set(giveawayId, channelId);
    }
  }

  clearPendingWinnersForGiveaway(giveawayId: string): void {
    this.pendingWinnersByGiveaway.delete(giveawayId);
    this.awaitingResponseIds.delete(giveawayId);
    this.channelIdByGiveaway.delete(giveawayId);
  }

  isWinnerAwaitingChatResponse(giveawayId: string, twitchUserId: string): boolean {
    return this.pendingWinnersByGiveaway.get(giveawayId)?.has(twitchUserId) ?? false;
  }

  getMeta(id: string): PublicGiveawayRuntimeMeta | undefined {
    return this.metaById.get(id);
  }

  isRegisteredLocally(giveawayId: string, twitchUserId: string): boolean {
    return this.registeredByGiveaway.get(giveawayId)?.has(twitchUserId) ?? false;
  }

  markRegisteredLocally(giveawayId: string, twitchUserId: string): void {
    if (!twitchUserId) return;
    let set = this.registeredByGiveaway.get(giveawayId);
    if (!set) {
      set = new Set<string>();
      this.registeredByGiveaway.set(giveawayId, set);
    }
    set.add(twitchUserId);
  }

  unmarkRegisteredLocally(giveawayId: string, twitchUserId: string): void {
    if (!twitchUserId) return;
    this.registeredByGiveaway.get(giveawayId)?.delete(twitchUserId);
  }

  register(meta: PublicGiveawayRuntimeMeta): void {
    this.metaById.set(meta.id, meta);
    let set = this.activeByChannel.get(meta.channelId);
    if (!set) {
      set = new Set<string>();
      this.activeByChannel.set(meta.channelId, set);
    }
    set.add(meta.id);
    this.syncActiveGauges();
  }

  unregister(id: string): void {
    const meta = this.metaById.get(id);
    this.metaById.delete(id);
    this.registeredByGiveaway.delete(id);
    if (!meta) {
      this.syncActiveGauges();
      return;
    }
    const set = this.activeByChannel.get(meta.channelId);
    if (set) {
      set.delete(id);
      if (set.size === 0) this.activeByChannel.delete(meta.channelId);
    }
    this.syncActiveGauges();
  }

  private handleEvent(raw: string): void {
    try {
      const data = JSON.parse(raw) as {
        event?: string;
        id?: string;
        meta?: PublicGiveawayRuntimeMeta;
        channelId?: string;
        twitchUserIds?: string[];
      };
      if (data.event === 'pubg-started' && data.meta) {
        this.register(data.meta);
        void this.redis
          .get(PUBG_KEYS.goWorkerAlive)
          .then((v) => {
            this.goWorkerActive = v === '1';
          })
          .catch(() => {});
      } else if (data.event === 'pubg-ended' && data.id) {
        this.unregister(data.id);
      } else if (
        data.event === 'pubg-winner-selected' &&
        data.id &&
        data.channelId &&
        data.twitchUserIds
      ) {
        this.setAwaitingChatWinners(data.id, data.channelId, data.twitchUserIds);
      }
    } catch (err) {
      this.logger.warn(
        `pubg:events parse error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async loadActive(): Promise<void> {
    try {
      const ids = await this.redis.smembers(PUBG_KEYS.active);
      for (const id of ids) {
        const raw = await this.redis.get(PUBG_KEYS.meta(id));
        if (!raw) {
          await this.redis.srem(PUBG_KEYS.active, id);
          continue;
        }
        const meta = JSON.parse(raw) as PublicGiveawayMeta;
        if (meta.status !== 'active') continue;
        this.register({
          id: meta.id,
          channelId: meta.channelId,
          channelLogin: meta.channelLogin,
          keywords: meta.keywords,
          anyMessage: meta.anyMessage,
          winnersCount: meta.winnersCount,
        });
      }
      if (this.metaById.size > 0) {
        this.logger.log(`Loaded ${this.metaById.size} active public giveaways`);
      }
    } catch (err) {
      this.logger.warn(`loadActive failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async loadAwaitingResponses(): Promise<void> {
    try {
      const ids = await this.redis.smembers(PUBG_KEYS.awaiting);
      for (const id of ids) {
        const [metaRaw, drawRaw] = await Promise.all([
          this.redis.get(PUBG_KEYS.meta(id)),
          this.redis.get(PUBG_KEYS.draw(id)),
        ]);
        if (!metaRaw || !drawRaw) {
          await this.redis.srem(PUBG_KEYS.awaiting, id);
          continue;
        }
        const meta = JSON.parse(metaRaw) as PublicGiveawayMeta;
        const draw = JSON.parse(drawRaw) as {
          winners?: Array<{ twitchUserId?: string; username?: string }>;
        };
        const twitchUserIds = [
          ...(draw.winners ?? []).map((w) => w.twitchUserId).filter(Boolean),
          ...(draw.winners ?? []).map((w) => w.username?.toLowerCase()).filter(Boolean),
        ] as string[];
        if (twitchUserIds.length === 0) {
          await this.redis.srem(PUBG_KEYS.awaiting, id);
          continue;
        }
        this.setAwaitingChatWinners(id, meta.channelId, twitchUserIds);
      }
    } catch (err) {
      this.logger.warn(
        `loadAwaitingResponses failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
