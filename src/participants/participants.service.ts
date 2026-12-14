import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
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

  /** Множество twitchUserId после fast-path регистрации (Redis SET в Lua). */
  private participantsSetKey(giveawayId: string): string {
    return `giveaway:participants:${giveawayId}`;
  }

  /** Кто писал в чат, но не прошёл правила или в чёрном списке (каждый зритель — один раз). */
  private rejectedSetKey(giveawayId: string): string {
    return `giveaway:rejected:${giveawayId}`;
  }

  private rejectedReasonKey(giveawayId: string): string {
    return `giveaway:rejected:why:${giveawayId}`;
  }

  /** Зритель не прошёл проверку (причина — для истории чата). true — новый в списке (счётчик вырос). */
  async markRejected(giveawayId: string, twitchUserId: string, reason?: string): Promise<boolean> {
    const key = this.rejectedSetKey(giveawayId);
    const why = this.rejectedReasonKey(giveawayId);
    const ttl = 7 * 24 * 60 * 60;
    const m = this.redisService.getClient().multi().sadd(key, twitchUserId).expire(key, ttl);
    if (reason) m.hset(why, twitchUserId, reason.slice(0, 300)).expire(why, ttl);
    const res = await m.exec();
    return Number(res?.[0]?.[1] ?? 0) > 0;
  }

  /** Прошёл проверку позже (например, набрал сообщения) — убираем из «не прошли». */
  async clearRejected(giveawayId: string, twitchUserId: string): Promise<boolean> {
    const client = this.redisService.getClient();
    await client.hdel(this.rejectedReasonKey(giveawayId), twitchUserId);
    return (await client.srem(this.rejectedSetKey(giveawayId), twitchUserId)) > 0;
  }

  /** Причины отказа по зрителям — для истории чата после перезагрузки */
  async getRejectedReasons(
    giveawayId: string,
    twitchUserIds: string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (twitchUserIds.length === 0) return out;
    const vals = await this.redisService
      .getClient()
      .hmget(this.rejectedReasonKey(giveawayId), ...twitchUserIds);
    twitchUserIds.forEach((id, i) => {
      if (vals[i]) out.set(id, vals[i] as string);
    });
    return out;
  }

  async getRejectedCount(giveawayId: string): Promise<number> {
    const n = await this.redisService.getClient().scard(this.rejectedSetKey(giveawayId));
    return Number.isFinite(n) ? n : 0;
  }

  /** Сколько человек добавлено в SET (участников «зашло» для Redis-счётчика). */
  async getJoinedCountFromRedis(giveawayId: string): Promise<number> {
    const n = await this.redisService.getClient().scard(this.participantsSetKey(giveawayId));
    return Number.isFinite(n) ? n : 0;
  }

  /** Joined из Redis или при пустом ключе — полный счёт из БД. */
  async getOrInitJoinedCount(giveawayId: string): Promise<number> {
    const fromRedis = await this.getJoinedCountFromRedis(giveawayId);
    if (fromRedis > 0) return fromRedis;
    return this.getParticipantCount(giveawayId, false);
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
    // SET NX EX: only set if key doesn't exist yet (avoids concurrent double-init)
    await this.redisService.getClient().set(key, String(count), 'EX', 24 * 60 * 60, 'NX');
    // Re-read authoritative value (another concurrent caller may have won the race)
    const final = await this.redisService.get(key);
    return final != null ? parseInt(final, 10) : count;
  }

  async updateEligibility(
    giveawayId: string,
    userId: string,
    isEligible: boolean,
    rejectionReason?: string,
  ): Promise<Participant> {
    // Optimistic update: only touch rows where isEligible actually differs.
    // This avoids a TOCTOU race between a separate findUnique + update pair.
    const changed = await this.prisma.participant.updateMany({
      where: {
        giveawayId,
        userId,
        isEligible: !isEligible, // only update if value is different
      },
      data: { isEligible, rejectionReason },
    });

    // Always return the current state of the row
    const updated = await this.prisma.participant.findUniqueOrThrow({
      where: { giveawayId_userId: { giveawayId, userId } },
    });

    // Adjust Redis counter only when the row actually changed
    if (changed.count > 0) {
      const key = this.eligibleCountKey(giveawayId);
      if (isEligible) {
        await this.redisService.incr(key);
        await this.redisService.expire(key, 24 * 60 * 60);
      } else {
        const newVal = await this.redisService.getClient().decr(key);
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

  /** Очищает только runtime-ключи в Redis, сохраняя историю Participant в PostgreSQL. */
  async clearRedisByGiveawayId(giveawayId: string): Promise<void> {
    const redis = this.redisService.getClient();
    const keys = await redis.keys(`participant:${giveawayId}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await redis.del(`giveaway:participants:${giveawayId}`);
    await redis.del(`giveaway:count:eligible:${giveawayId}`);
    await redis.del(`giveaway:bitmap:${giveawayId}`);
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
    await redis.del(`giveaway:bitmap:${giveawayId}`);
    return deleted.count;
  }
}
