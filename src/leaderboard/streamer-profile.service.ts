import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { LuckBalanceService } from '../fairness/luck-balance.service.js';

const CACHE_SEC = 300;
const RECENT = 30;
/** Публичный /draw запускает кто угодно — в счёт канала берём только розыгрыши и раздачи самого стримера */
const OWN_SOURCES = ['STREAMER', 'SKIN_DROP'] as const;

export interface StreamerProfileWin {
  giveawayId: string;
  rollIndex: number;
  source: 'STREAMER' | 'SKIN_DROP';
  title: string;
  username: string;
  twitchUserId: string;
  drawnAt: string;
  ticket: number;
  pool: number;
  drandRound: number | null;
  skin: {
    name: string;
    image: string;
    rarityColor: string;
    price: number | null;
    delivered: boolean;
  } | null;
}

export interface StreamerProfile {
  login: string;
  name: string;
  avatar: string | null;
  channelId: string;
  since: string;
  stats: {
    giveaways: number;
    skinDrops: number;
    winners: number;
    uniqueWinners: number;
    skinsWon: number;
    skinsDelivered: number;
    /** Сумма цен разыгранных скинов, ₽ (у кого цена указана) */
    valueWon: number;
    valueDelivered: number;
    drandVerified: number;
    lastDrawAt: string | null;
  };
  fairness: {
    days: number;
    wins: number;
    expectedWins: number;
    anomalies: number;
    topWinners: { username: string; wins: number; expected: number }[];
  } | null;
  recent: StreamerProfileWin[];
  generatedAt: string;
}

/** Публичная страница стримера /c/:login — сколько раздал, кому и насколько честно */
@Injectable()
export class StreamerProfileService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Optional() private readonly luck?: LuckBalanceService,
  ) {}

  async profile(loginRaw: string): Promise<StreamerProfile> {
    const login = loginRaw.trim().toLowerCase().replace(/^@/, '');
    const cacheKey = `lb:v1:profile:${login}`;
    const cached = await this.redis.get(cacheKey).catch(() => null);
    if (cached) return JSON.parse(cached) as StreamerProfile;

    const streamer = await this.prisma.streamer.findFirst({
      where: { twitchUsername: { equals: login, mode: 'insensitive' }, isActive: true },
      select: {
        id: true,
        twitchChannelId: true,
        twitchUsername: true,
        twitchChannelName: true,
        twitchAvatar: true,
        createdAt: true,
      },
    });
    if (!streamer) throw new NotFoundException('Стример не найден');
    // Аккаунт бота сайта — не стример
    const bot = await this.prisma.botCredential.findUnique({
      where: { twitchUserId: streamer.twitchChannelId },
      select: { id: true },
    });
    if (bot) throw new NotFoundException('Стример не найден');

    const channelId = streamer.twitchChannelId;
    const sessionWhere = { channelId, source: { in: [...OWN_SOURCES] } };

    const [rolls, drops] = await Promise.all([
      this.prisma.fairnessRoll.findMany({
        where: { status: 'COMPLETED', outcome: 'WON', session: sessionWhere },
        orderBy: { drawnAt: 'desc' },
        select: {
          giveawayId: true,
          rollIndex: true,
          winnerUsername: true,
          winnerTwitchUserId: true,
          drawnAt: true,
          winningTicket: true,
          participantsCount: true,
          drandRound: true,
          session: { select: { source: true, title: true } },
        },
      }),
      this.prisma.skinDrop.findMany({
        where: { streamerId: streamer.id },
        select: {
          id: true,
          skinName: true,
          skinImage: true,
          rarityColor: true,
          price: true,
          winners: {
            where: { status: 'WON' },
            select: { twitchUserId: true, rollIndex: true, delivered: true },
          },
        },
      }),
    ]);

    const dropById = new Map(drops.map((d) => [d.id, d]));
    let skinsWon = 0;
    let skinsDelivered = 0;
    let valueWon = 0;
    let valueDelivered = 0;
    for (const d of drops) {
      for (const w of d.winners) {
        skinsWon += 1;
        valueWon += d.price ?? 0;
        if (w.delivered) {
          skinsDelivered += 1;
          valueDelivered += d.price ?? 0;
        }
      }
    }

    // Только розыгрыши, где победитель выбран: отменённые и пустые не в счёт
    const drawnOf = (src: string) =>
      new Set(rolls.filter((r) => r.session.source === src).map((r) => r.giveawayId)).size;
    const recent: StreamerProfileWin[] = rolls.slice(0, RECENT).map((r) => {
      const drop = r.session.source === 'SKIN_DROP' ? dropById.get(r.giveawayId) : undefined;
      const dropWinner = drop?.winners.find((w) => w.rollIndex === r.rollIndex);
      return {
        giveawayId: r.giveawayId,
        rollIndex: r.rollIndex,
        source: r.session.source === 'SKIN_DROP' ? 'SKIN_DROP' : 'STREAMER',
        title: r.session.title,
        username: r.winnerUsername,
        twitchUserId: r.winnerTwitchUserId,
        drawnAt: r.drawnAt.toISOString(),
        ticket: r.winningTicket,
        pool: r.participantsCount,
        drandRound: r.drandRound ?? null,
        skin: drop
          ? {
              name: drop.skinName,
              image: drop.skinImage,
              rarityColor: drop.rarityColor,
              price: drop.price ?? null,
              delivered: dropWinner?.delivered ?? false,
            }
          : null,
      };
    });

    const calib = this.luck ? await this.luck.calibration(login, 90).catch(() => null) : null;

    const result: StreamerProfile = {
      login: streamer.twitchUsername.toLowerCase(),
      name: streamer.twitchChannelName || streamer.twitchUsername,
      avatar: streamer.twitchAvatar ?? null,
      channelId,
      since: streamer.createdAt.toISOString(),
      stats: {
        giveaways: drawnOf('STREAMER'),
        skinDrops: drawnOf('SKIN_DROP'),
        winners: rolls.length,
        uniqueWinners: new Set(rolls.map((r) => r.winnerTwitchUserId)).size,
        skinsWon,
        skinsDelivered,
        valueWon,
        valueDelivered,
        drandVerified: rolls.filter((r) => r.drandRound != null).length,
        lastDrawAt: rolls[0]?.drawnAt.toISOString() ?? null,
      },
      fairness:
        calib && calib.sessions > 0
          ? {
              days: calib.days,
              wins: calib.wins,
              expectedWins: calib.expectedWins,
              anomalies: calib.anomalies,
              topWinners: calib.topWinners.slice(0, 5).map((v) => ({
                username: v.username,
                wins: v.wins,
                expected: v.expected,
              })),
            }
          : null,
      recent,
      generatedAt: new Date().toISOString(),
    };
    await this.redis.set(cacheKey, JSON.stringify(result), CACHE_SEC).catch(() => undefined);
    return result;
  }
}
