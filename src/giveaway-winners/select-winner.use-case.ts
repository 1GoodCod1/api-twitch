import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { WinnersService } from '../winners/winners.service.js';

interface RandomParticipantRow {
  userId: string;
  twitchUserId: string;
  twitchUsername: string;
}

/**
 * Use-case: выбрать одного победителя по активному розыгрышу.
 * Единственная ответственность: пул участников → случайный выбор → запись победителя + публикация.
 * Используется из GiveawaysService (при завершении, ручной выбор) и из WinnersController (после реролла).
 * С любыми параметрами: сначала из eligible, при пустом пуле — из всех участников.
 */
@Injectable()
export class SelectWinnerUseCase {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly winnersService: WinnersService,
  ) {}

  async run(giveawayId: string): Promise<void> {
    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id: giveawayId },
      include: { streamer: true },
    });

    if (!giveaway) {
      throw new BadRequestException('Розыгрыш не найден');
    }

    const existingWinners = await this.prisma.winner.findMany({
      where: {
        giveawayId,
        status: { in: ['WON', 'REROLLED'] },
      },
      select: { userId: true },
    });
    const excludeUserIds = existingWinners.map((w) => w.userId);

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

    const winner = picked[0];

    const winnerRecord = await this.winnersService.create({
      giveawayId,
      userId: winner.userId,
      streamerId: giveaway.streamerId,
      twitchUserId: winner.twitchUserId,
      twitchUsername: winner.twitchUsername,
    });

    await this.prisma.giveaway.update({
      where: { id: giveawayId },
      data: { winnerSelectedAt: new Date() },
    });

    await this.redisService.publish(
      'giveaway:*',
      JSON.stringify({
        event: 'winner-selected',
        giveawayId,
        payload: winnerRecord,
      }),
    );
  }
}
