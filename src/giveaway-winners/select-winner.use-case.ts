import { LockBusyError, withRedisLock, type LockRedisClient } from '../common/redis-lock.js';
import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { GiveawayRule, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { WinnersService } from '../winners/winners.service.js';
import { RulesEngineService } from '../rules-engine/rules-engine.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { FairnessService } from '../fairness/fairness.service.js';
import { ParticipantRegistrationService } from '../participants/participant-registration.service.js';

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

/** TTL distributed-лока на выбор победителя — защита от двойного клика / гонки запросов (с запасом под ожидание drand). */
const SELECT_WINNER_LOCK_TTL_SEC = 45;

/**
 * Use-case: выбрать одного победителя по активному розыгрышу.
 * Единственная ответственность: пул участников → криптографический Provably Fair выбор (HMAC-SHA256) → запись победителя + публикация.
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
    @Optional() private readonly rulesEngine?: RulesEngineService,
    @Optional() private readonly crypto?: CryptoService,
    @Optional() private readonly fairnessService?: FairnessService,
    @Optional() private readonly participantRegistration?: ParticipantRegistrationService,
  ) {}

  async run(giveawayId: string): Promise<void> {
    const lockKey = `lock:select-winner:${giveawayId}`;
    const lockClient = this.redisService.getClient?.();
    // Замок продлевается, пока идут броски: при отсеве по правилам их бывает до 50 по 3–5 с,
    // и 45-секундный замок истекал посреди выбора — второй клик давал лишнего победителя
    if (lockClient && typeof (lockClient as { eval?: unknown }).eval === 'function') {
      try {
        await withRedisLock(
          lockClient as unknown as LockRedisClient,
          lockKey,
          SELECT_WINNER_LOCK_TTL_SEC,
          () => this.runLocked(giveawayId),
        );
      } catch (err) {
        if (err instanceof LockBusyError) {
          throw new BadRequestException('Выбор победителя уже выполняется. Подождите секунду.');
        }
        throw err;
      }
      return;
    }
    if (lockClient?.set) {
      const acquired = await lockClient.set(lockKey, '1', 'EX', SELECT_WINNER_LOCK_TTL_SEC, 'NX');
      if (acquired !== 'OK') {
        throw new BadRequestException('Выбор победителя уже выполняется. Подождите секунду.');
      }
    }

    try {
      await this.runLocked(giveawayId);
    } finally {
      // Снимаем лок не по ошибке — на всякий случай, основной guard это TTL.
      await lockClient?.del?.(lockKey).catch(() => undefined);
    }
  }

  private async runLocked(giveawayId: string): Promise<void> {
    await this.participantRegistration?.forceFlush().catch(() => undefined);

    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id: giveawayId },
      include: { streamer: true, rules: true },
    });

    if (!giveaway) {
      throw new BadRequestException('Розыгрыш не найден');
    }

    // Считаем сколько слотов уже занято: WON занимает слот.
    // REROLLED и BLOCKED освобождают слот, но исключают пользователя из повторного выпадения.
    const existingWinners = await this.prisma.winner.findMany({
      where: {
        giveawayId,
        status: { in: ['WON', 'REROLLED', 'BLOCKED'] },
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

    const excludeUserIds = new Set(existingWinners.map((w) => w.userId).filter(Boolean));
    const excludeTwitchUserIds = new Set(
      existingWinners.map((w) => w.twitchUserId).filter(Boolean),
    );
    // Исключённые стримером через радар твинков (RadarService.giveawayExcludedKey)
    const radarExcluded =
      (await this.redisService
        .getClient?.()
        ?.smembers(`radar:x:${giveawayId}`)
        .catch(() => [])) ?? [];
    for (const uid of radarExcluded) excludeTwitchUserIds.add(uid);

    // Сборка контекста для sync rules check на draw-time. Decrypt access token один раз —
    // дальше rulesEngine использует Redis-кэш per-user, повторные проверки бесплатны.
    let accessToken = '';
    if (giveaway.rules && this.crypto && giveaway.streamer?.accessToken) {
      try {
        accessToken = this.crypto.decrypt(giveaway.streamer.accessToken);
      } catch (err) {
        this.logger.warn(
          `Failed to decrypt streamer token for giveaway ${giveawayId}: ${String(err)}`,
        );
      }
    }
    const channelId = giveaway.streamer?.twitchChannelId ?? '';
    const settings = (giveaway.settings as Record<string, unknown>) || {};
    const entryMode =
      typeof settings.entryMode === 'string' ? settings.entryMode.trim().toLowerCase() : '';
    const isChannelPoints = entryMode === 'channel_points';

    let winner: RandomParticipantRow;
    let fairnessRollIndex: number | null = null;

    if (this.fairnessService) {
      const pf = await this.pickAndVerifyWinnerProvablyFair(
        giveawayId,
        giveaway.rules ?? null,
        accessToken,
        channelId,
        excludeUserIds,
        excludeTwitchUserIds,
      );
      winner = pf.winner;
      fairnessRollIndex = pf.rollIndex;
    } else {
      winner = await this.pickAndVerifyWinner(
        giveawayId,
        giveaway.rules ?? null,
        accessToken,
        channelId,
        isChannelPoints,
        excludeUserIds,
        excludeTwitchUserIds,
      );
    }

    const winnerRecord = await this.winnersService.create({
      giveawayId,
      userId: winner.userId,
      streamerId: giveaway.streamerId,
      twitchUserId: winner.twitchUserId,
      twitchUsername: winner.twitchUsername,
    });

    if (this.fairnessService && fairnessRollIndex !== null) {
      await this.fairnessService.attachWinnerIdToRoll(
        giveawayId,
        fairnessRollIndex,
        winnerRecord.id,
        wonCount + 1 >= winnersCount,
      );
    }

    // Победитель записан, но розыгрыш остаётся ACTIVE.
    // Закрывает его только стример: «Завершить» в окне победителя или «В архив» на карточке.
    // Таймер, если он был, не трогаем и не перезаписываем endedAt.
    await this.prisma.giveaway.update({
      where: { id: giveawayId },
      data: { winnerSelectedAt: new Date() },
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
   * Детерминированный криптографический выбор (Provably Fair HMAC-SHA256)
   * с фиксацией канонического пула билетов и логированием каждого броска (включая отклонённые по правилам).
   */
  private async pickAndVerifyWinnerProvablyFair(
    giveawayId: string,
    rules: GiveawayRule | null,
    accessToken: string,
    channelId: string,
    excludeUserIds: Set<string>,
    excludeTwitchUserIds: Set<string>,
  ): Promise<{ winner: RandomParticipantRow; rollIndex: number }> {
    const fairness = this.fairnessService!;
    const session = await fairness.ensureStreamerSession(giveawayId);

    const allParticipants = await this.prisma.participant.findMany({
      where: { giveawayId },
      orderBy: [{ entryTimestamp: 'asc' }, { twitchUserId: 'asc' }],
    });

    if (allParticipants.length === 0) {
      throw new BadRequestException('Нет участников для выбора победителя');
    }

    const participantByTwitchId = new Map(allParticipants.map((p) => [p.twitchUserId, p]));

    const initialEligible = allParticipants.filter((p) => p.isEligible);
    await fairness.snapshotPoolEntriesIfEmpty(
      giveawayId,
      initialEligible.length > 0 ? initialEligible : allParticipants,
    );

    const rejectedUserIds = new Set(excludeUserIds);
    const rejectedTwitchUserIds = new Set(excludeTwitchUserIds);

    for (let attempt = 0; attempt < MAX_RULES_VERIFY_ATTEMPTS; attempt++) {
      const remainingFrozen = await fairness.getRemainingFrozenPool(giveawayId);
      const poolCandidates = remainingFrozen.filter((entry) => {
        const dbRow = participantByTwitchId.get(entry.twitchUserId);
        if (!dbRow) return false;
        if (rejectedUserIds.has(dbRow.userId)) return false;
        if (rejectedTwitchUserIds.has(entry.twitchUserId)) return false;
        return true;
      });

      if (poolCandidates.length === 0) {
        throw new BadRequestException('Нет участников для выбора победителя');
      }

      const roll = await fairness.executeAndRecordRoll({
        giveawayId,
        serverSeed: session.serverSeed,
        poolCandidates,
        outcome: 'WON',
      });

      const matched = participantByTwitchId.get(roll.picked.twitchUserId);
      if (!matched) {
        throw new BadRequestException('Нет участников для выбора победителя');
      }

      const candidate: RandomParticipantRow = {
        userId: matched.userId,
        twitchUserId: matched.twitchUserId,
        twitchUsername: matched.twitchUsername,
      };

      if (!rules || !accessToken || !this.rulesEngine) {
        return { winner: candidate, rollIndex: roll.rollIndex };
      }

      const result = await this.rulesEngine.evaluateRules(
        giveawayId,
        { twitchUserId: candidate.twitchUserId, twitchUsername: candidate.twitchUsername },
        rules,
        accessToken,
        channelId,
      );

      if (result.eligible) {
        return { winner: candidate, rollIndex: roll.rollIndex };
      }

      this.logger.debug(
        `Candidate ${candidate.twitchUsername} rejected by rules: ${result.rejectionReason} (attempt ${attempt + 1}/${MAX_RULES_VERIFY_ATTEMPTS})`,
      );
      await fairness.markRollRejectedByRules(giveawayId, roll.rollIndex, result.rejectionReason);
      await fairness.updateEntryEligibility(
        giveawayId,
        candidate.twitchUserId,
        false,
        result.rejectionReason,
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
   * Fallback-путь выбора победителя (для юнит-тестов без FairnessService).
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

      if (!rules || !accessToken || !this.rulesEngine) {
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

    const excludeClause =
      excludeUserIds.size > 0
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
    const removed =
      (await this.redisService.srem?.(setKey, candidate.twitchUserId).catch(() => 0)) ?? 0;
    if (removed > 0) {
      await this.redisService
        .getClient?.()
        ?.decr(`giveaway:count:eligible:${giveawayId}`)
        .catch(() => undefined);
    }
  }

  private async pickFromRedisSet(
    giveawayId: string,
    excludeTwitchUserIds: Set<string>,
  ): Promise<RandomParticipantRow | null> {
    if (typeof this.redisService.scard !== 'function') return null;

    const setKey = `giveaway:participants:${giveawayId}`;

    const size = await this.redisService.scard(setKey);
    if (size === 0) return null;

    if (excludeTwitchUserIds.size >= size) return null;

    let pickedTwitchUserId: string | null = null;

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
