import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { GIVEAWAY_REDIS_CHANNELS } from './giveaway-redis.constants.js';
import { GiveawayChatRuntimeService } from './giveaway-chat-runtime.service.js';

/**
 * Подписки Redis только для пайплайна чата (активные розыгрыши, pending-победители).
 * Каналы те же, что и у WebSocket — на стороне Redis один SUBSCRIBE, колбэки мультиплексируются в RedisService.
 */
@Injectable()
export class TwitchChatGiveawayRedisListenerService {
  private readonly logger = new Logger(TwitchChatGiveawayRedisListenerService.name);
  private giveawayEventsCallback?: (message: string) => void;
  private giveawayWildcardCallback?: (message: string) => void;

  constructor(
    private readonly redisService: RedisService,
    private readonly runtime: GiveawayChatRuntimeService,
  ) {}

  async subscribeAll(): Promise<void> {
    this.giveawayWildcardCallback = (message: string) => {
      try {
        const data = JSON.parse(message) as {
          event?: string;
          giveawayId?: string;
          payload?: { twitchUserId?: string };
        };
        if (data.event === 'winner-selected' && data.giveawayId) {
          const twitchUserId = data.payload?.twitchUserId;
          if (twitchUserId) {
            this.runtime.setAwaitingChatWinners(data.giveawayId, [twitchUserId]);
          }
        }
      } catch {
        /* ignore */
      }
    };
    await this.redisService.subscribe(
      GIVEAWAY_REDIS_CHANNELS.wildcard,
      this.giveawayWildcardCallback,
    );

    this.giveawayEventsCallback = (message: string) => {
      try {
        const data = JSON.parse(message) as {
          event?: string;
          giveawayId?: string;
          channelId?: string;
        };
        const { event, giveawayId, channelId } = data;

        switch (event) {
          case 'giveaway-started':
            if (channelId && giveawayId) {
              this.runtime.registerGiveaway(giveawayId, channelId);
            }
            break;
          case 'giveaway-ended':
            if (giveawayId) {
              this.runtime.invalidateGiveawayCache(giveawayId);
              this.runtime.unregisterGiveaway(giveawayId);
              this.runtime.clearPendingWinnersForGiveaway(giveawayId);
            }
            break;
          default:
            break;
        }
      } catch (error) {
        this.logger.error(
          'Error handling giveaway event',
          error instanceof Error ? error.stack : String(error),
        );
      }
    };
    await this.redisService.subscribe(GIVEAWAY_REDIS_CHANNELS.events, this.giveawayEventsCallback);
  }

  async unsubscribeAll(): Promise<void> {
    if (this.giveawayWildcardCallback) {
      await this.redisService.unsubscribe(
        GIVEAWAY_REDIS_CHANNELS.wildcard,
        this.giveawayWildcardCallback,
      );
      this.giveawayWildcardCallback = undefined;
    }
    if (this.giveawayEventsCallback) {
      await this.redisService.unsubscribe(
        GIVEAWAY_REDIS_CHANNELS.events,
        this.giveawayEventsCallback,
      );
      this.giveawayEventsCallback = undefined;
    }
  }
}
