import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { getBitmapOffset } from '../redis/redis-bitmap.util.js';
import {
  type ChannelPointsRedemptionEventV1,
  normalizeEntryMode,
  readRewardIdFromSettings,
} from './channel-points.types.js';
import { CryptoService } from '../common/crypto/crypto.service.js';

/**
 * Регистрация участника по выкупу награды баллами канала Twitch.
 * Баллы суммируются в Participant.entryWeight (вес при случайном выборе победителя).
 */
@Injectable()
export class ChannelPointsRedemptionService {
  private readonly logger = new Logger(ChannelPointsRedemptionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly cryptoService: CryptoService,
    private readonly configService: ConfigService,
  ) {}

  async applyRedemption(event: ChannelPointsRedemptionEventV1): Promise<void> {
    const broadcasterId = event.broadcaster_user_id;
    const rewardId = event.reward?.id;
    const twitchUserId = event.user_id;
    const username = (event.user_login || event.user_name || 'viewer').trim() || 'viewer';
    const cost = Math.max(1, Math.floor(Number(event.reward?.cost) || 1));

    if (!broadcasterId || !rewardId || !twitchUserId) {
      this.logger.warn('channel points: missing broadcaster_user_id, reward.id or user_id');
      return;
    }

    const active = await this.prisma.giveaway.findMany({
      where: {
        status: 'ACTIVE',
        streamer: { twitchChannelId: broadcasterId },
      },
      include: { streamer: true, rules: true },
    });

    const matched = active.filter((g) => {
      const settings = (g.settings as Record<string, unknown> | null) ?? {};
      if (normalizeEntryMode(settings.entryMode) !== 'channel_points') return false;
      return readRewardIdFromSettings(settings) === rewardId;
    });

    if (matched.length === 0) {
      return;
    }

    const user = await this.prisma.user.upsert({
      where: { twitchUserId },
      create: { twitchUserId, twitchUsername: username },
      update: { twitchUsername: username },
      select: { id: true },
    });

    for (const giveaway of matched) {
      if (giveaway.rules) {
        this.logger.warn(
          `Giveaway ${giveaway.id}: правила участия заданы — режим баллов их не проверяет; уберите правила в форме.`,
        );
      }

      await this.registerOne(giveaway.id, user.id, twitchUserId, username, cost, event);
    }

    const streamer = matched[0]?.streamer;
    if (streamer && event.id && event.reward?.id) {
      await this.fulfillRedemption(streamer.id, event).catch((err: unknown) =>
        this.logger.warn(
          `fulfill redemption failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  }

  private async registerOne(
    giveawayId: string,
    userId: string,
    twitchUserId: string,
    twitchUsername: string,
    cost: number,
    event: ChannelPointsRedemptionEventV1,
  ): Promise<void> {
    const entryLabel = event.reward?.title
      ? `Баллы: ${event.reward.title} (${cost})`
      : `Баллы канала: ${cost}`;

    const existing = await this.prisma.participant.findUnique({
      where: {
        giveawayId_twitchUserId: { giveawayId, twitchUserId },
      },
    });

    if (existing) {
      await this.prisma.participant.update({
        where: { id: existing.id },
        data: {
          entryWeight: { increment: cost },
          entryMessage: entryLabel,
          isEligible: true,
        },
      });
      await this.publishJoined(giveawayId, userId, twitchUserId, twitchUsername, true);
      return;
    }

    const bitOffset = getBitmapOffset(twitchUserId);
    const registered = await this.redisService.checkAndRegisterParticipant(
      giveawayId,
      twitchUserId,
      bitOffset,
      true,
    );

    if (registered === 0) {
      const dup = await this.prisma.participant.findUnique({
        where: { giveawayId_twitchUserId: { giveawayId, twitchUserId } },
      });
      if (dup) {
        await this.prisma.participant.update({
          where: { id: dup.id },
          data: {
            entryWeight: { increment: cost },
            entryMessage: entryLabel,
            isEligible: true,
          },
        });
        await this.publishJoined(giveawayId, userId, twitchUserId, twitchUsername, true);
      }
      return;
    }

    try {
      await this.prisma.participant.create({
        data: {
          giveawayId,
          userId,
          twitchUserId,
          twitchUsername,
          entryWeight: cost,
          entryMessage: entryLabel,
          isEligible: true,
        },
      });
    } catch (err: unknown) {
      this.logger.warn(
        `participant create failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    const cacheKey = `participant:${giveawayId}:${twitchUserId}`;
    await this.redisService.set(cacheKey, '1', 3600);
    const participantsKey = `giveaway:participants:${giveawayId}`;
    await this.redisService.sadd(participantsKey, twitchUserId);
    await this.redisService.expire(participantsKey, 24 * 60 * 60);
    const countKey = `giveaway:count:eligible:${giveawayId}`;
    await this.redisService.incr(countKey);
    await this.redisService.expire(countKey, 24 * 60 * 60);

    await this.publishJoined(giveawayId, userId, twitchUserId, twitchUsername, true);
  }

  private async publishJoined(
    giveawayId: string,
    userId: string,
    twitchUserId: string,
    twitchUsername: string,
    isEligible: boolean,
  ): Promise<void> {
    await this.redisService.publish(
      'giveaway:*',
      JSON.stringify({
        event: 'participant-joined',
        giveawayId,
        payload: { userId, twitchUserId, twitchUsername, isEligible },
      }),
    );

    const g = await this.prisma.giveaway.findUnique({
      where: { id: giveawayId },
      select: { streamerId: true },
    });
    if (g?.streamerId) {
      const [eligible, joined] = await Promise.all([
        this.prisma.participant.count({ where: { giveawayId, isEligible: true } }),
        this.prisma.participant.count({ where: { giveawayId } }),
      ]);
      await this.redisService.publish(
        'giveaway:*',
        JSON.stringify({
          event: 'participant-count',
          giveawayId,
          streamerId: g.streamerId,
          payload: { count: eligible, eligible, joined },
        }),
      );
    }
  }

  private async fulfillRedemption(
    streamerId: string,
    event: ChannelPointsRedemptionEventV1,
  ): Promise<void> {
    const redemptionId = event.id;
    const rewardId = event.reward?.id;
    const broadcasterId = event.broadcaster_user_id;
    if (!redemptionId || !rewardId || !broadcasterId) return;

    const streamer = await this.prisma.streamer.findUnique({
      where: { id: streamerId },
    });
    if (!streamer) return;

    const accessToken = this.cryptoService.decrypt(streamer.accessToken);
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
    if (!clientId) return;

    const params = new URLSearchParams({
      id: redemptionId,
      broadcaster_id: broadcasterId,
      reward_id: rewardId,
    });
    const res = await fetch(
      `https://api.twitch.tv/helix/channel_points/custom_redemptions?${params}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Client-Id': clientId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status: 'FULFILLED' }),
      },
    );

    if (!res.ok) {
      const text = await res.text();
      this.logger.warn(`Twitch fulfill redemption ${res.status}: ${text}`);
    }
  }
}
