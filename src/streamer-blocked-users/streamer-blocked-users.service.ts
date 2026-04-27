import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';

/**
 * Сервис глобального блок-листа стримера.
 *
 * Источник правды — Postgres (`StreamerBlockedUser`).
 * Для O(1) проверки в hot-path регистрации участников зеркалим список в Redis SET
 * `streamer:blocked:{streamerId}`. Загружаем лениво при первой проверке (ключ-маркер
 * `streamer:blocked:{streamerId}:loaded` с TTL 1 час).
 */
@Injectable()
export class StreamerBlockedUsersService {
  private readonly logger = new Logger(StreamerBlockedUsersService.name);

  /** TTL флага «список в Redis актуален». При старте сервера лениво заполнится снова. */
  private static readonly REDIS_LOADED_TTL_SEC = 3600;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Быстрая проверка: заблокирован ли пользователь у этого стримера.
   * Работает за O(1) (Redis SISMEMBER) после первой загрузки.
   */
  async isBlocked(streamerId: string, twitchUserId: string): Promise<boolean> {
    await this.ensureLoadedIntoRedis(streamerId);
    const found = await this.redis.sismember(this.setKey(streamerId), twitchUserId);
    return found === 1;
  }

  /** Список заблокированных (для админ-UI). */
  async list(streamerId: string) {
    return this.prisma.streamerBlockedUser.findMany({
      where: { streamerId },
      orderBy: { blockedAt: 'desc' },
    });
  }

  /** Добавить пользователя в блок-лист. Идемпотентно: на повторе обновим reason. */
  async block(
    streamerId: string,
    twitchUserId: string,
    twitchUsername: string,
    reason?: string,
  ): Promise<void> {
    await this.prisma.streamerBlockedUser.upsert({
      where: {
        streamerId_twitchUserId: { streamerId, twitchUserId },
      },
      update: {
        twitchUsername,
        reason: reason ?? null,
      },
      create: {
        streamerId,
        twitchUserId,
        twitchUsername,
        reason: reason ?? null,
      },
    });

    // Зеркалим в Redis (если кэш ещё не загружен — ensure его подгрузит уже с этим членом).
    await this.redis.sadd(this.setKey(streamerId), twitchUserId);
  }

  /** Снять блокировку. */
  async unblock(streamerId: string, twitchUserId: string): Promise<void> {
    const existing = await this.prisma.streamerBlockedUser.findUnique({
      where: { streamerId_twitchUserId: { streamerId, twitchUserId } },
    });
    if (!existing) {
      throw new NotFoundException('Пользователь не найден в блок-листе');
    }
    await this.prisma.streamerBlockedUser.delete({
      where: { streamerId_twitchUserId: { streamerId, twitchUserId } },
    });
    await this.redis.srem(this.setKey(streamerId), twitchUserId);
  }

  /**
   * Лениво заполняет Redis SET блок-листом, если ещё не загружен.
   * Гонка двух параллельных запросов даст лишний DB-fetch — это безвредно.
   */
  private async ensureLoadedIntoRedis(streamerId: string): Promise<void> {
    const flagKey = this.loadedFlagKey(streamerId);
    const isLoaded = await this.redis.getClient().exists(flagKey);
    if (isLoaded === 1) return;

    const records = await this.prisma.streamerBlockedUser.findMany({
      where: { streamerId },
      select: { twitchUserId: true },
    });

    if (records.length > 0) {
      await this.redis.sadd(this.setKey(streamerId), ...records.map((r) => r.twitchUserId));
    }
    // Ставим флаг с TTL — даже если блок-лист пуст, не лезем в БД на каждое сообщение.
    await this.redis.set(flagKey, '1', StreamerBlockedUsersService.REDIS_LOADED_TTL_SEC);
    this.logger.debug(`Loaded ${records.length} blocked users for streamer ${streamerId} into Redis`);
  }

  private setKey(streamerId: string): string {
    return `streamer:blocked:${streamerId}`;
  }

  private loadedFlagKey(streamerId: string): string {
    return `streamer:blocked:${streamerId}:loaded`;
  }
}
