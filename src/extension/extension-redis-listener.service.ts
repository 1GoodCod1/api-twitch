import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ExtensionPubSubService } from './extension-pubsub.service.js';

/**
 * Listens to giveaway:* Redis events from the main giveaway/chat pipeline
 * and rebroadcasts them via Twitch PubSub so extension panels update in real-time
 * when participants join via chat or channel points.
 */
@Injectable()
export class ExtensionRedisListenerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExtensionRedisListenerService.name);
  private callback?: (raw: string) => void;
  private readonly channelCache = new Map<string, string>();
  private readonly CHANNEL_CACHE_MAX = 500;

  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
    private readonly pubsub: ExtensionPubSubService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.callback = (raw: string) => {
      void this.handle(raw);
    };
    await this.redis.subscribe('giveaway:*', this.callback);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.callback) {
      await this.redis.unsubscribe('giveaway:*', this.callback).catch(() => undefined);
    }
  }

  private async handle(raw: string): Promise<void> {
    let data: {
      event?: string;
      giveawayId?: string;
      payload?: {
        count?: number;
        twitchUserId?: string;
        twitchUsername?: string;
        wonCount?: number;
        winnersCount?: number;
        isEligible?: boolean;
      };
    };
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!data.event || !data.giveawayId) return;

    if (
      data.event !== 'participant-count' &&
      data.event !== 'participant-joined' &&
      data.event !== 'winner-selected'
    ) {
      return;
    }
    if (
      data.event === 'winner-selected' &&
      typeof data.payload?.winnersCount === 'number' &&
      data.payload.winnersCount > 1
    ) {
      return;
    }

    this.logger.log(
      `Got Redis event: ${data.event} for giveaway ${data.giveawayId}, count=${data.payload?.count}`,
    );

    let channelId = this.channelCache.get(data.giveawayId);
    if (!channelId) {
      const giveaway = await this.prisma.giveaway.findUnique({
        where: { id: data.giveawayId },
        include: { streamer: { select: { twitchChannelId: true } } },
      });
      if (!giveaway?.streamer?.twitchChannelId) {
        this.logger.warn(`No streamer/channelId for giveaway ${data.giveawayId}`);
        return;
      }
      channelId = giveaway.streamer.twitchChannelId;
      if (this.channelCache.size >= this.CHANNEL_CACHE_MAX) {
        const firstKey = this.channelCache.keys().next().value as string;
        this.channelCache.delete(firstKey);
      }
      this.channelCache.set(data.giveawayId, channelId);
    }

    if (data.event === 'participant-count' && typeof data.payload?.count === 'number') {
      this.logger.log(
        `Broadcasting participant_added count=${data.payload.count} to channel ${channelId}`,
      );
      this.pubsub.broadcast(channelId, {
        type: 'participant_added',
        count: data.payload.count,
        userId: data.payload.twitchUserId,
      });
    } else if (
      data.event === 'participant-joined' &&
      typeof data.payload?.twitchUserId === 'string'
    ) {
      const countRaw = await this.redis.get(`giveaway:count:eligible:${data.giveawayId}`);
      const count = countRaw !== null ? Number(countRaw) : 0;
      this.pubsub.broadcast(channelId, {
        type: 'participant_added',
        count,
        userId: data.payload.twitchUserId,
      });
    } else if (data.event === 'winner-selected' && data.payload?.twitchUserId) {
      this.pubsub.broadcast(channelId, {
        type: 'giveaway_ended',
        winnerId: data.payload.twitchUserId,
        winnerDisplayName: data.payload.twitchUsername ?? 'Winner',
      });
    }
  }
}
