import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { GiveawayRule, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { WinnersService } from '../winners/winners.service.js';
import { RulesEngineService } from '../rules-engine/rules-engine.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';

interface RandomParticipantRow {
  userId: string;
  twitchUserId: string;
  twitchUsername: string;
}

/** Максимум попыток SRANDMEMBER при коллизии с excluded (предыдущими победителями). */
const REDIS_RANDMEMBER_MAX_RETRIES = 10;

/** Максимум кандидатов, которых проверяем на правила за один draw. После этого предела
 *  считаем что подходящих нет и возвращаем ошибку. Защита от бесконечного цикла, если
 *  все участники не проходят правила (редкий case с очень жёсткими правилами). */
const MAX_RULES_VERIFY_ATTEMPTS = 50;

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
    private readonly rulesEngine: RulesEngineService,
    private readonly crypto: CryptoService,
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

    const excludeUserIds = new Set(existingWinners.map((w) => w.userId));
    const excludeTwitchUserIds = new Set(existingWinners.map((w) => w.twitchUserId));

    // Сборка контекста для sync rules check на draw-time. Decrypt access token один раз —
    // дальше rulesEngine использует Redis-кэш per-user, повторные проверки бесплатны.
    let accessToken = '';
    if (giveaway.rules) {
      try {
        accessToken = this.crypto.decrypt(giveaway.streamer.accessToken);
      } catch (err) {
        this.logger.warn(`Failed to decrypt streamer token for giveaway ${giveawayId}: ${String(err)}`);
      }
    }
    const channelId = giveaway.streamer.twitchChannelId;
    const settings = (giveaway.settings as Record<string, unknown>) || {};
    const entryMode =
      typeof settings.entryMode === 'string' ? settings.entryMode.trim().toLowerCase() : '';
    const isChannelPoints = entryMode === 'channel_points';

    const winner = await this.pickAndVerifyWinner(
      giveawayId,
      giveaway.rules,
      accessToken,
      channelId,
      isChannelPoints,
      excludeUserIds,
      excludeTwitchUserIds,
    );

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
   * Pick a random candidate and verify rules at draw-time. The chat-join hot path no longer
   * runs Helix-based eligibility checks (scale-independent registration), so all rule
   * verification happens here, only for the few candidates we actually consider as winners.
   *
   * Loop: pickRandomCandidate → if rules → evaluateRules. On reject, persist `isEligible=false`
   * + remove from Redis pool, then retry. Bounded by MAX_RULES_VERIFY_ATTEMPTS to avoid
   * pathological cases where every single participant fails rules.
   */
  private async pickAndVerifyWinner(
    giveawayId: string,
    rules: GiveawayRule | null,
    accessToken: string,
    channelId: string,
    isChannelPoints: boolean,
    excludeUserIds: Set<string>,
    excludeTwitchUserIds: Set<string>,
  ): Promise<RandomParticipantRow> {
    const rejectedUserIds = new Set(excludeUserIds);
    const rejectedTwitchUserIds = new Set(excludeTwitchUserIds);

    for (let attempt = 0; attempt < MAX_RULES_VERIFY_ATTEMPTS; attempt++) {
      const candidate = await this.pickRandomCandidate(
        giveawayId,
        rejectedUserIds,
        rejectedTwitchUserIds,
        isChannelPoints,
      );
      if (!candidate) {
        throw new BadRequestException('Нет участников для выбора победителя');
      }

      // No rules → take the first random candidate, no Helix calls.
      if (!rules || !accessToken) {
        return candidate;
      }

      const result = await this.rulesEngine.evaluateRules(
        giveawayId,
        { twitchUserId: candidate.twitchUserId, twitchUsername: candidate.twitchUsername },
        rules,
        accessToken,
        channelId,
      );

      if (result.eligible) {
        return candidate;
      }

      this.logger.debug(
        `Candidate ${candidate.twitchUsername} rejected by rules: ${result.rejectionReason} (attempt ${attempt + 1}/${MAX_RULES_VERIFY_ATTEMPTS})`,
      );
      await this.markCandidateIneligible(giveawayId, candidate, result.rejectionReason);
      rejectedUserIds.add(candidate.userId);
      rejectedTwitchUserIds.add(candidate.twitchUserId);
    }

    throw new BadRequestException(
      `После ${MAX_RULES_VERIFY_ATTEMPTS} попыток не нашли участника, удовлетворяющего правилам розыгрыша.`,
    );
  }

  /**
   * Pick a random participant honouring excludes. Tries (in order):
   *   1. Redis SET fast-path (skipped for channel_points — Redis SET is uniform, ignores entryWeight)
   *   2. SQL with isEligible=true filter (weighted by entryWeight)
   *   3. SQL without eligibility filter (legacy safety net for older participants;
   *      will likely be rejected by rules verification and demoted)
   */
  private async pickRandomCandidate(
    giveawayId: string,
    excludeUserIds: Set<string>,
    excludeTwitchUserIds: Set<string>,
    isChannelPoints: boolean,
  ): Promise<RandomParticipantRow | null> {
    if (!isChannelPoints) {
      const fromRedis = await this.pickFromRedisSet(giveawayId, excludeTwitchUserIds);
      if (fromRedis && !excludeUserIds.has(fromRedis.userId)) {
        return fromRedis;
      }
    }

    const excludeClause = excludeUserIds.size > 0
      ? Prisma.sql`AND "userId" NOT IN (${Prisma.join([...excludeUserIds])})`
      : Prisma.empty;

    const fromEligibleSql = await this.prisma.$queryRaw<RandomParticipantRow[]>`
      SELECT "userId", "twitchUserId", "twitchUsername"
      FROM "Participant"
      WHERE "giveawayId" = ${giveawayId}
        AND "isEligible" = true
        ${excludeClause}
      ORDER BY (-ln(random()) / GREATEST("entryWeight"::double precision, 1.0))
      LIMIT 1
    `;
    if (fromEligibleSql.length > 0) return fromEligibleSql[0];

    const fromAnySql = await this.prisma.$queryRaw<RandomParticipantRow[]>`
      SELECT "userId", "twitchUserId", "twitchUsername"
      FROM "Participant"
      WHERE "giveawayId" = ${giveawayId}
        ${excludeClause}
      ORDER BY (-ln(random()) / GREATEST("entryWeight"::double precision, 1.0))
      LIMIT 1
    `;
    return fromAnySql[0] ?? null;
  }

  /** Persist isEligible=false + reason; remove from Redis SET and decrement live count.
   *  Uses srem return value as the source of truth for whether to decrement, so concurrent
   *  rolls or retried calls don't double-count. */
  private async markCandidateIneligible(
    giveawayId: string,
    candidate: RandomParticipantRow,
    reason: string | undefined,
  ): Promise<void> {
    await this.prisma.participant
      .update({
        where: { giveawayId_userId: { giveawayId, userId: candidate.userId } },
        data: { isEligible: false, rejectionReason: reason ?? null },
      })
      .catch(() => undefined);

    const setKey = `giveaway:participants:${giveawayId}`;
    const removed = await this.redisService.srem(setKey, candidate.twitchUserId).catch(() => 0);
    if (removed && removed > 0) {
      await this.redisService
        .getClient()
        .decr(`giveaway:count:eligible:${giveawayId}`)
        .catch(() => undefined);
    }
  }

  /**
   * Pick random twitchUserId from Redis SET (SRANDMEMBER) excluding `excludeTwitchUserIds`.
   * Returns null if pool is empty / fully excluded / picked user is missing in DB.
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
      const candidates = await this.redisService.srandmemberCount(setKey, 50);
      pickedTwitchUserId = candidates.find((c) => !excludeTwitchUserIds.has(c)) ?? null;
    }

    if (!pickedTwitchUserId) return null;

    const participant = await this.prisma.participant.findUnique({
      where: {
        giveawayId_twitchUserId: {
          giveawayId,
          twitchUserId: pickedTwitchUserId,
        },
      },
      select: { userId: true, twitchUserId: true, twitchUsername: true, isEligible: true },
    });
    if (!participant || !participant.isEligible) return null;

    return {
      userId: participant.userId,
      twitchUserId: participant.twitchUserId,
      twitchUsername: participant.twitchUsername,
    };
  }
}
