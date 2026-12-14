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
const NET_COUNTS = 'blocknet:counts';
const NET_LOADED = 'blocknet:counts:loaded';

export interface NetworkFlagged {
  twitchUserId: string;
  twitchUsername: string;
  /** У скольких других каналов сети в чёрном списке */
  channels: number;
  lastAt: string | null;
  blockedByMe: boolean;
}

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
    await this.invalidateNetwork();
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
    await this.invalidateNetwork();
  }

  /* ---------- Общий чёрный список (по желанию стримеров) ---------- */

  /**
   * Почему зрителю нельзя войти: свой чёрный список или общий (порог включён и набран).
   * Общий учитывается, только если стример сам участвует в обмене.
   */
  async entryBlock(
    streamerId: string,
    twitchUserId: string,
  ): Promise<{ kind: 'own' } | { kind: 'network'; channels: number } | null> {
    if (await this.isBlocked(streamerId, twitchUserId)) return { kind: 'own' };
    const cfg = await this.networkConfig(streamerId);
    if (!cfg.share || cfg.min < 1) return null;
    const channels = await this.networkCount(twitchUserId);
    return channels >= cfg.min ? { kind: 'network', channels } : null;
  }

  /** У скольких каналов сети зритель в чёрном списке */
  async networkCount(twitchUserId: string): Promise<number> {
    await this.ensureNetworkLoaded();
    const raw = await this.redis.getClient().hget(NET_COUNTS, twitchUserId);
    return Number(raw) || 0;
  }

  /** То же для пачки зрителей (радар) */
  async networkCounts(twitchUserIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (twitchUserIds.length === 0) return out;
    await this.ensureNetworkLoaded();
    const client = this.redis.getClient();
    for (let i = 0; i < twitchUserIds.length; i += 1000) {
      const chunk = twitchUserIds.slice(i, i + 1000);
      const vals = await client.hmget(NET_COUNTS, ...chunk);
      chunk.forEach((id, k) => {
        const n = Number(vals[k]) || 0;
        if (n > 0) out.set(id, n);
      });
    }
    return out;
  }

  async networkConfig(streamerId: string): Promise<{ share: boolean; min: number }> {
    const key = `blocknet:cfg:${streamerId}`;
    const cached = await this.redis.get(key).catch(() => null);
    if (cached) {
      const [share, min] = cached.split(',');
      return { share: share === '1', min: Number(min) || 0 };
    }
    const s = await this.prisma.streamer.findUnique({
      where: { id: streamerId },
      select: { blocklistShare: true, networkBlockMin: true },
    });
    const cfg = { share: !!s?.blocklistShare, min: s?.networkBlockMin ?? 0 };
    await this.redis.set(key, `${cfg.share ? 1 : 0},${cfg.min}`, 600).catch(() => undefined);
    return cfg;
  }

  async setNetworkConfig(streamerId: string, share: boolean, min: number): Promise<void> {
    const safeMin = [0, 2, 3, 5].includes(min) ? min : 0;
    await this.prisma.streamer.update({
      where: { id: streamerId },
      data: { blocklistShare: share, networkBlockMin: share ? safeMin : 0 },
    });
    await this.redis.del(`blocknet:cfg:${streamerId}`);
    await this.invalidateNetwork();
  }

  /** Сводка для страницы чёрного списка: сколько каналов в сети и кого отметили несколько каналов */
  async networkSummary(streamerId: string) {
    const cfg = await this.networkConfig(streamerId);
    const members = await this.prisma.streamer.count({
      where: { blocklistShare: true, isActive: true },
    });
    if (!cfg.share) return { ...cfg, members, flagged: [] as NetworkFlagged[] };
    const rows = await this.prisma.streamerBlockedUser.groupBy({
      by: ['twitchUserId'],
      where: { streamer: { blocklistShare: true }, streamerId: { not: streamerId } },
      _count: { streamerId: true },
      _max: { blockedAt: true },
      having: { streamerId: { _count: { gte: 2 } } },
      orderBy: { _count: { streamerId: 'desc' } },
      take: 100,
    });
    const ids = rows.map((r) => r.twitchUserId);
    const [names, mine] = await Promise.all([
      this.prisma.streamerBlockedUser.findMany({
        where: { twitchUserId: { in: ids } },
        orderBy: { blockedAt: 'desc' },
        select: { twitchUserId: true, twitchUsername: true },
      }),
      this.prisma.streamerBlockedUser.findMany({
        where: { streamerId, twitchUserId: { in: ids } },
        select: { twitchUserId: true },
      }),
    ]);
    const nameOf = new Map<string, string>();
    for (const n of names)
      if (!nameOf.has(n.twitchUserId)) nameOf.set(n.twitchUserId, n.twitchUsername);
    const mineSet = new Set(mine.map((m) => m.twitchUserId));
    const flagged: NetworkFlagged[] = rows.map((r) => ({
      twitchUserId: r.twitchUserId,
      twitchUsername: nameOf.get(r.twitchUserId) ?? r.twitchUserId,
      channels: r._count.streamerId,
      lastAt: r._max.blockedAt ? r._max.blockedAt.toISOString() : null,
      blockedByMe: mineSet.has(r.twitchUserId),
    }));
    return { ...cfg, members, flagged };
  }

  /** Счётчики «у скольких каналов сети в чёрном списке» — в Redis, пересборка раз в 10 минут или по изменению */
  private async ensureNetworkLoaded(): Promise<void> {
    const client = this.redis.getClient();
    if ((await client.exists(NET_LOADED)) === 1) return;
    const rows = await this.prisma.streamerBlockedUser.groupBy({
      by: ['twitchUserId'],
      where: { streamer: { blocklistShare: true } },
      _count: { streamerId: true },
    });
    const multi = client.multi().del(NET_COUNTS);
    for (let i = 0; i < rows.length; i += 1000) {
      const flat: string[] = [];
      for (const r of rows.slice(i, i + 1000))
        flat.push(r.twitchUserId, String(r._count.streamerId));
      if (flat.length) multi.hset(NET_COUNTS, ...flat);
    }
    multi.set(NET_LOADED, '1', 'EX', 600);
    await multi.exec();
  }

  private async invalidateNetwork(): Promise<void> {
    await this.redis.del(NET_LOADED).catch(() => 0);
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
    this.logger.debug(
      `Loaded ${records.length} blocked users for streamer ${streamerId} into Redis`,
    );
  }

  private setKey(streamerId: string): string {
    return `streamer:blocked:${streamerId}`;
  }

  private loadedFlagKey(streamerId: string): string {
    return `streamer:blocked:${streamerId}:loaded`;
  }
}
