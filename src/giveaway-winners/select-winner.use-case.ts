import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { WinnersService } from '../winners/winners.service.js';

interface RandomParticipantRow {
  userId: string;
  twitchUserId: string;
  twitchUsername: string;
}

/** Максимум попыток SRANDMEMBER при коллизии с excluded (предыдущими победителями). */
const REDIS_RANDMEMBER_MAX_RETRIES = 10;

/** TTL distributed-лока на выбор победителя — защита от двойного клика / гонки запросов. */
const SELECT_WINNER_LOCK_TTL_SEC = 3;

/**
 * Use-case: выбрать одного победителя по активному розыгрышу.
 * Единственная ответственность: пул участников → случайный выбор → запись победителя + публикация.
 * Используется из GiveawaysService (при завершении, ручной выбор) и из WinnersController (после реролла).
 * С любыми параметрами: сначала из eligible, при пустом пуле — из всех участников.
 */
@Injectable()
export class SelectWinnerUseCase {
  private readonly logger = new Logger(SelectWinnerUseCase.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly winnersService: WinnersService,
  ) {}

  async run(giveawayId: string): Promise<void> {
    const lockKey = `lock:select-winner:${giveawayId}`;
    const lockClient = this.redisService.getClient();
    const acquired = await lockClient.set(lockKey, '1', 'EX', SELECT_WINNER_LOCK_TTL_SEC, 'NX');
    if (acquired !== 'OK') {
      throw new BadRequestException('Выбор победителя уже выполняется. Подождите секунду.');
    }

    try {
      await this.runLocked(giveawayId);
    } finally {
      // Снимаем лок не по ошибке — на всякий случай, основной guard это TTL.
      await lockClient.del(lockKey).catch(() => undefined);
    }
  }

  private async runLocked(giveawayId: string): Promise<void> {
    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id: giveawayId },
      include: { streamer: true, rules: true },
    });

    if (!giveaway) {
      throw new BadRequestException('Розыгрыш не найден');
    }

    // Считаем сколько слотов уже занято: WON и REROLLED — занимают слот.
    // BLOCKED — освобождает (стример может выбрать на его место нового, до общего лимита).
    const existingWinners = await this.prisma.winner.findMany({
      where: {
        giveawayId,
        status: { in: ['WON', 'REROLLED'] },
      },
      select: { userId: true, twitchUserId: true, status: true },
    });
    const wonCount = existingWinners.filter((w) => w.status === 'WON').length;
    const winnersCount = giveaway.winnersCount ?? 1;

    // Гард по лимиту. Нажали "Выбрать ещё", когда уже все слоты заняты — стоп.
    // (Реролл попадает сюда уже после того, как старый записан REROLLED → освободил слот.)
    if (wonCount >= winnersCount) {
      throw new BadRequestException(
        `Все ${winnersCount} победителей уже выбраны для этого розыгрыша.`,
      );
    }

    const excludeUserIds = existingWinners.map((w) => w.userId);
    const excludeTwitchUserIds = new Set(existingWinners.map((w) => w.twitchUserId));

    // ============================================================================
    // Fast Path: Redis SRANDMEMBER
    // Применим когда: (1) нет правил → все участники eligible, (2) не channel_points
    // → все веса = 1. На 100k участников: O(1) вместо O(N) seq scan в Postgres.
    // ============================================================================
    const settings = (giveaway.settings as Record<string, unknown>) || {};
    const entryMode =
      typeof settings.entryMode === 'string' ? settings.entryMode.trim().toLowerCase() : '';
    const canUseRedisFastPath = !giveaway.rules && entryMode !== 'channel_points';

    let winner: RandomParticipantRow | null = null;

    if (canUseRedisFastPath) {
      winner = await this.pickFromRedisSet(giveawayId, excludeTwitchUserIds);
      if (winner) {
        this.logger.debug(`Winner picked via Redis fast path for giveaway ${giveawayId}`);
      }
    }

    // ============================================================================
    // Fallback: SQL взвешенный выбор (для правил и channel_points)
    // ============================================================================
    if (!winner) {
      // Сырой SQL с ORDER BY RANDOM() LIMIT 1 — O(N) один проход по индексу,
      // без загрузки всех участников в Node-память. На 50k → ~20-50ms вместо ~500ms.
      const excludeClause = excludeUserIds.length
        ? Prisma.sql`AND "userId" NOT IN (${Prisma.join(excludeUserIds)})`
        : Prisma.empty;

      /** Взвешенный случайный выбор: вес = entryWeight (баллы канала); равные шансы при весе 1. */
      let picked = await this.prisma.$queryRaw<RandomParticipantRow[]>`
        SELECT "userId", "twitchUserId", "twitchUsername"
        FROM "Participant"
        WHERE "giveawayId" = ${giveawayId}
          AND "isEligible" = true
          ${excludeClause}
        ORDER BY (-ln(random()) / GREATEST("entryWeight"::double precision, 1.0))
        LIMIT 1
      `;

      if (picked.length === 0) {
        picked = await this.prisma.$queryRaw<RandomParticipantRow[]>`
          SELECT "userId", "twitchUserId", "twitchUsername"
          FROM "Participant"
          WHERE "giveawayId" = ${giveawayId}
            ${excludeClause}
          ORDER BY (-ln(random()) / GREATEST("entryWeight"::double precision, 1.0))
          LIMIT 1
        `;
      }

      if (picked.length === 0) {
        throw new BadRequestException('Нет участников для выбора победителя');
      }

      winner = picked[0];
    }

    const winnerRecord = await this.winnersService.create({
      giveawayId,
      userId: winner.userId,
      streamerId: giveaway.streamerId,
      twitchUserId: winner.twitchUserId,
      twitchUsername: winner.twitchUsername,
    });

    // Если добрали последний слот — фиксируем endedAt + статус ENDED, чтобы UI
    // не ждал ручного клика «Завершить». Сам giveaway-таймер не трогаем — он
    // просто отработает в холостую (no-op для уже завершённого).
    const isLastSlot = wonCount + 1 >= winnersCount;
    await this.prisma.giveaway.update({
      where: { id: giveawayId },
      data: {
        winnerSelectedAt: new Date(),
        ...(isLastSlot
          ? {
              status: 'ENDED' as const,
              endedAt: new Date(),
            }
          : {}),
      },
    });

    // Плоская форма payload — обратно совместима со старым фронтом, читавшим
    // поля прямо у объекта winner (id, twitchUsername, ...). Новые поля
    // wonCount/winnersCount добавлены прицепом и игнорируются старым клиентом.
    await this.redisService.publish(
      'giveaway:*',
      JSON.stringify({
        event: 'winner-selected',
        giveawayId,
        payload: {
          ...winnerRecord,
          wonCount: wonCount + 1,
          winnersCount,
        },
      }),
    );
  }

  /**
   * Быстрый выбор через Redis SET: SRANDMEMBER + retry при коллизии с excluded.
   * Возвращает null если SET пуст или если после N попыток все подобранные
   * twitchUserId пересеклись с excluded (маловероятно, но fallback на SQL).
   *
   * SET `giveaway:participants:{id}` наполняется Lua-скриптом при регистрации.
   * В Fast Path (без правил) все участники eligible, поэтому SET = eligible pool.
   */
  private async pickFromRedisSet(
    giveawayId: string,
    excludeTwitchUserIds: Set<string>,
  ): Promise<RandomParticipantRow | null> {
    const setKey = `giveaway:participants:${giveawayId}`;

    // Быстрый чек: пуст ли SET (SCARD = O(1))
    const size = await this.redisService.scard(setKey);
    if (size === 0) return null;

    // Если excluded больше самого пула — бессмысленно пытаться
    if (excludeTwitchUserIds.size >= size) return null;

    let pickedTwitchUserId: string | null = null;

    // Если excluded мал относительно пула — одиночный SRANDMEMBER с retry
    if (excludeTwitchUserIds.size < size / 2) {
      for (let attempt = 0; attempt < REDIS_RANDMEMBER_MAX_RETRIES; attempt++) {
        const candidate = await this.redisService.srandmember(setKey);
        if (!candidate) return null;
        if (!excludeTwitchUserIds.has(candidate)) {
          pickedTwitchUserId = candidate;
          break;
        }
      }
    } else {
      // Excluded большой — берём пачку и фильтруем
      const candidates = await this.redisService.srandmemberCount(setKey, 50);
      pickedTwitchUserId = candidates.find((c) => !excludeTwitchUserIds.has(c)) ?? null;
    }

    if (!pickedTwitchUserId) return null;

    // Ищем userId и username одним точечным запросом по уникальному индексу
    // (giveawayId, twitchUserId). Это ~1-2ms, даже на 100k таблице.
    const participant = await this.prisma.participant.findUnique({
      where: {
        giveawayId_twitchUserId: {
          giveawayId,
          twitchUserId: pickedTwitchUserId,
        },
      },
      select: { userId: true, twitchUserId: true, twitchUsername: true, isEligible: true },
    });

    // Страховка: если участник не в DB (ещё в буфере) или isEligible=false —
    // возвращаем null, чтобы использовать SQL-путь.
    if (!participant || !participant.isEligible) return null;

    return {
      userId: participant.userId,
      twitchUserId: participant.twitchUserId,
      twitchUsername: participant.twitchUsername,
    };
  }
}
