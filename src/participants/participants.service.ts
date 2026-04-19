import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { Participant } from '@prisma/client';

@Injectable()
export class ParticipantsService {
  constructor(
    private prisma: PrismaService,
    private redisService: RedisService,
  ) {}

  async addParticipant(
    giveawayId: string,
    userId: string,
    twitchUserId: string,
    twitchUsername: string,
    message?: string,
    isEligible: boolean = false,
    rejectionReason?: string,
  ): Promise<Participant> {
    const cacheKey = `participant:${giveawayId}:${twitchUserId}`;
    const exists = await this.redisService.exists(cacheKey);
    
    if (exists) {
      const existing = await this.prisma.participant.findUnique({
        where: {
          giveawayId_userId: {
            giveawayId,
            userId,
          },
        },
      });
      if (existing) return existing;
    }

    const participant = await this.prisma.participant.create({
      data: {
        giveawayId,
        userId,
        twitchUserId,
        twitchUsername,
        entryMessage: message,
        isEligible,
        rejectionReason,
      },
    });

    await this.redisService.set(cacheKey, '1', 3600);
    const participantsKey = `giveaway:participants:${giveawayId}`;
    await this.redisService.sadd(participantsKey, twitchUserId);
    await this.redisService.expire(participantsKey, 24 * 60 * 60);

    if (isEligible) {
      const countKey = `giveaway:count:eligible:${giveawayId}`;
      await this.redisService.incr(countKey);
      await this.redisService.expire(countKey, 24 * 60 * 60);
    }

    return participant;
  }

  async getParticipants(giveawayId: string, eligibleOnly: boolean = false): Promise<Participant[]> {
    return this.prisma.participant.findMany({
      where: {
        giveawayId,
        ...(eligibleOnly && { isEligible: true }),
      },
      orderBy: {
        entryTimestamp: 'desc',
      },
    });
  }

  async getParticipantCount(giveawayId: string, eligibleOnly: boolean = false): Promise<number> {
    return this.prisma.participant.count({
      where: {
        giveawayId,
        ...(eligibleOnly && { isEligible: true }),
      },
    });
  }

  private eligibleCountKey(giveawayId: string): string {
    return `giveaway:count:eligible:${giveawayId}`;
  }

  /** Счётчик eligible из Redis (быстро, без запроса к БД). */
  async getEligibleCountFromRedis(giveawayId: string): Promise<number> {
    const val = await this.redisService.get(this.eligibleCountKey(giveawayId));
    return val ? parseInt(val, 10) : 0;
  }

  /** При join комнаты: если ключа нет — инициализировать из БД и положить в Redis. */
  async getOrInitEligibleCount(giveawayId: string): Promise<number> {
    const key = this.eligibleCountKey(giveawayId);
    const val = await this.redisService.get(key);
    if (val != null) return parseInt(val, 10);
    const count = await this.getParticipantCount(giveawayId, true);
    await this.redisService.set(key, String(count), 24 * 60 * 60);
    return count;
  }

  async updateEligibility(
    giveawayId: string,
    userId: string,
    isEligible: boolean,
    rejectionReason?: string,
  ): Promise<Participant> {
    const prev = await this.prisma.participant.findUnique({
      where: { giveawayId_userId: { giveawayId, userId } },
      select: { isEligible: true },
    });
    const updated = await this.prisma.participant.update({
      where: {
        giveawayId_userId: {
          giveawayId,
          userId,
        },
      },
      data: {
        isEligible,
        rejectionReason,
      },
    });
    if (prev && prev.isEligible !== isEligible) {
      const key = this.eligibleCountKey(giveawayId);
      if (isEligible) {
        await this.redisService.incr(key);
        await this.redisService.expire(key, 24 * 60 * 60);
      } else {
        // Атомарный декремент с защитой от отрицательных значений
        // Используем Lua-скрипт или DECR с последующей проверкой
        const newVal = await this.redisService.getClient().decr(key);
        // Если стало отрицательным (race condition), сбрасываем в 0
        if (newVal < 0) {
          await this.redisService.set(key, '0', 24 * 60 * 60);
        }
      }
    }
    return updated;
  }

  async hasParticipated(giveawayId: string, twitchUserId: string): Promise<boolean> {
    const cacheKey = `participant:${giveawayId}:${twitchUserId}`;
    const exists = await this.redisService.exists(cacheKey);
    
    if (exists) {
      return true;
    }

    const participant = await this.prisma.participant.findUnique({
      where: {
        giveawayId_twitchUserId: {
          giveawayId,
          twitchUserId,
        },
      },
    });

    if (participant) {
      await this.redisService.set(cacheKey, '1', 3600);
      return true;
    }

    return false;
  }

  async clearByGiveawayId(giveawayId: string): Promise<number> {
    const deleted = await this.prisma.participant.deleteMany({
      where: { giveawayId },
    });
    const redis = this.redisService.getClient();
    const keys = await redis.keys(`participant:${giveawayId}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await redis.del(`giveaway:participants:${giveawayId}`);
    await redis.del(`giveaway:count:eligible:${giveawayId}`);
    return deleted.count;
  }
}
