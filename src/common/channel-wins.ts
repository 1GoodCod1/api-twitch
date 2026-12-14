import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Выигрывал ли зритель на канале хоть раз — в розыгрышах или раздачах скинов.
 * Переброшенные и заблокированные победы не считаются: приз человек не получил.
 */
export async function hasEverWonOnChannel(
  prisma: PrismaService,
  streamerId: string,
  twitchUserId: string,
): Promise<boolean> {
  const [giveawayWin, dropWin] = await Promise.all([
    prisma.winner.findFirst({
      where: { streamerId, twitchUserId, status: 'WON' },
      select: { id: true },
    }),
    prisma.skinDropWinner.findFirst({
      where: { twitchUserId, status: 'WON', drop: { streamerId } },
      select: { id: true },
    }),
  ]);
  return Boolean(giveawayWin || dropWin);
}
