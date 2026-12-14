import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';

/**
 * Публичные рейтинги зрителей и список стримеров платформы.
 *
 * Источники:
 *  - победы, рероллы, участия, винрейт — журнал честности (FairnessRoll / FairnessEntry):
 *    одинаково для розыгрышей из панели стримера и быстрого отбора /draw;
 *  - сообщения, время в чате, лучшая серия эфиров — счётчики бота (ChannelViewer),
 *    они накопительные, поэтому фильтр по периоду к ним не применяется.
 */

export const METRICS = [
  'wins',
  'participations',
  'winrate',
  'rerolls',
  'messages',
  'watchtime',
  'streak',
] as const;
export type Metric = (typeof METRICS)[number];
export const PERIODS = ['all', '30d', '7d', '1d'] as const;
export type Period = (typeof PERIODS)[number];
export const SOURCES = ['all', 'streamer', 'draw'] as const;
export type Source = (typeof SOURCES)[number];

const FAIRNESS_METRICS: Metric[] = ['wins', 'participations', 'winrate', 'rerolls'];
/** Винрейт считаем только у тех, кто участвовал хотя бы столько раз */
export const WINRATE_MIN_ENTRIES = 5;
const CACHE_SEC = 60;
const CHANNELS_CACHE_SEC = 300;

/** Боты чата — не зрители */
const BOTS = [
  'nightbot',
  'streamelements',
  'moobot',
  'fossabot',
  'wizebot',
  'streamlabs',
  'soundalerts',
  'sery_bot',
  'commanderroot',
  'streamstickers',
  'kofistreambot',
  'botrixoficial',
  'pokemoncommunitygame',
];

export type LeaderboardQuery = {
  metric: Metric;
  channel: string | null;
  period: Period;
  source: Source;
  q: string | null;
  limit: number;
  offset: number;
};

export type LeaderboardRow = {
  rank: number;
  twitchUserId: string;
  username: string;
  value: number;
  /** Доп. цифры: для винрейта — победы и участия, для остальных — когда последний раз */
  wins?: number;
  entries?: number;
  lastAt?: string | null;
};

export type LeaderboardResult = {
  metric: Metric;
  channel: string | null;
  period: Period;
  source: Source;
  /** Применились ли период и источник (для счётчиков бота — нет) */
  periodApplies: boolean;
  total: number;
  rows: LeaderboardRow[];
  hasMore: boolean;
  generatedAt: string;
};

type RawRow = {
  uid: string;
  name: string;
  value: number | string;
  rank: bigint | number;
  wins?: number | null;
  entries?: number | null;
  last_at?: Date | null;
};

function since(period: Period): Date | null {
  const days = period === '30d' ? 30 : period === '7d' ? 7 : period === '1d' ? 1 : 0;
  return days ? new Date(Date.now() - days * 86_400_000) : null;
}

@Injectable()
export class LeaderboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async leaderboard(query: LeaderboardQuery): Promise<LeaderboardResult> {
    const key = `lb:v2:${query.metric}:${query.channel ?? '*'}:${query.period}:${query.source}:${query.q ?? ''}:${query.offset}:${query.limit}`;
    const cached = await this.redis.get(key).catch(() => null);
    if (cached) return JSON.parse(cached) as LeaderboardResult;

    const fair = FAIRNESS_METRICS.includes(query.metric);
    const { agg, extraCols, tie } = fair ? this.fairnessAgg(query) : this.botAgg(query);
    const nameFilter = query.q
      ? Prisma.sql`WHERE lower(name) LIKE ${`%${query.q.toLowerCase().replace(/_/g, '\\_')}%`} ESCAPE '\\'`
      : Prisma.empty;

    const [rows, totalRows] = await Promise.all([
      this.prisma.$queryRaw<RawRow[]>`
        WITH agg AS (${agg}),
        ranked AS (
          SELECT agg.*, ROW_NUMBER() OVER (ORDER BY value DESC, ${tie}, name ASC) AS rank FROM agg
          WHERE lower(name) NOT IN (${Prisma.join(BOTS)})
        )
        SELECT uid, name, value, rank ${extraCols} FROM ranked
        ${nameFilter}
        ORDER BY rank ASC
        LIMIT ${query.limit + 1} OFFSET ${query.offset}
      `,
      this.prisma.$queryRaw<{ total: bigint }[]>`
        WITH agg AS (${agg})
        SELECT COUNT(*)::bigint AS total FROM agg WHERE lower(name) NOT IN (${Prisma.join(BOTS)})
      `,
    ]);

    const result: LeaderboardResult = {
      metric: query.metric,
      channel: query.channel,
      period: fair ? query.period : 'all',
      source: fair ? query.source : 'all',
      periodApplies: fair,
      total: Number(totalRows[0]?.total ?? 0),
      hasMore: rows.length > query.limit,
      generatedAt: new Date().toISOString(),
      rows: rows.slice(0, query.limit).map((r) => ({
        rank: Number(r.rank),
        twitchUserId: r.uid,
        username: r.name,
        value: Number(r.value),
        ...(r.wins != null ? { wins: Number(r.wins) } : {}),
        ...(r.entries != null ? { entries: Number(r.entries) } : {}),
        ...(r.last_at !== undefined
          ? { lastAt: r.last_at ? new Date(r.last_at).toISOString() : null }
          : {}),
      })),
    };
    await this.redis.set(key, JSON.stringify(result), CACHE_SEC).catch(() => undefined);
    return result;
  }

  /** Победы / рероллы / участия / винрейт — по журналу честности */
  /** tie — кто выше при равном значении (места уникальные) */
  private fairnessAgg(q: LeaderboardQuery): {
    agg: Prisma.Sql;
    extraCols: Prisma.Sql;
    tie: Prisma.Sql;
  } {
    const from = since(q.period);
    const sessionWhere = Prisma.sql`
      ${q.channel ? Prisma.sql`AND lower(s."channelLogin") = ${q.channel}` : Prisma.empty}
      ${q.source === 'streamer' ? Prisma.sql`AND s."source" = 'STREAMER'` : q.source === 'draw' ? Prisma.sql`AND s."source" = 'PUBLIC_DRAW'` : Prisma.empty}
    `;
    const rollsBy = (outcome: string) => Prisma.sql`
      SELECT r."winnerTwitchUserId" AS uid,
             (array_agg(r."winnerUsername" ORDER BY r."drawnAt" DESC))[1] AS name,
             COUNT(*)::int AS value,
             MAX(r."drawnAt") AS last_at
      FROM "FairnessRoll" r
      JOIN "FairnessSession" s ON s."giveawayId" = r."giveawayId"
      WHERE r."outcome" = ${outcome}
        ${from ? Prisma.sql`AND r."drawnAt" >= ${from}` : Prisma.empty}
        ${sessionWhere}
      GROUP BY r."winnerTwitchUserId"
    `;
    const entries = Prisma.sql`
      SELECT e."twitchUserId" AS uid,
             (array_agg(e."twitchUsername" ORDER BY e."entryTimestamp" DESC))[1] AS name,
             COUNT(*)::int AS value,
             MAX(e."entryTimestamp") AS last_at
      FROM "FairnessEntry" e
      JOIN "FairnessSession" s ON s."giveawayId" = e."giveawayId"
      WHERE e."isEligible" = true
        ${from ? Prisma.sql`AND e."entryTimestamp" >= ${from}` : Prisma.empty}
        ${sessionWhere}
      GROUP BY e."twitchUserId"
    `;
    const lastAt = Prisma.sql`, last_at`;
    const recent = Prisma.sql`last_at DESC NULLS LAST`;
    switch (q.metric) {
      case 'wins':
        return { agg: rollsBy('WON'), extraCols: lastAt, tie: recent };
      case 'rerolls':
        return { agg: rollsBy('REROLLED'), extraCols: lastAt, tie: recent };
      case 'participations':
        return { agg: entries, extraCols: lastAt, tie: recent };
      default:
        return {
          agg: Prisma.sql`
            SELECT p.uid, p.name,
                   ROUND(w.value * 100.0 / p.value, 1)::float AS value,
                   w.value AS wins, p.value AS entries
            FROM (${entries}) p
            JOIN (${rollsBy('WON')}) w ON w.uid = p.uid
            WHERE p.value >= ${WINRATE_MIN_ENTRIES}
          `,
          extraCols: Prisma.sql`, wins, entries`,
          tie: Prisma.sql`entries DESC`,
        };
    }
  }

  /** Сообщения / время в чате / лучшая серия — по счётчикам бота */
  private botAgg(q: LeaderboardQuery): { agg: Prisma.Sql; extraCols: Prisma.Sql; tie: Prisma.Sql } {
    const value =
      q.metric === 'messages'
        ? Prisma.sql`SUM(cv."messagesCount")::int`
        : q.metric === 'watchtime'
          ? Prisma.sql`SUM(cv."watchtimeMinutes")::int`
          : Prisma.sql`MAX(cv."bestStreak")::int`;
    const toggle =
      q.metric === 'watchtime'
        ? Prisma.sql`AND st."botWatchtime" = true`
        : q.metric === 'streak'
          ? Prisma.sql`AND st."botStreak" = true`
          : Prisma.empty;
    return {
      agg: Prisma.sql`
        SELECT t.uid, t.name, t.value FROM (
          SELECT cv."twitchUserId" AS uid,
                 COALESCE(MAX(u."twitchUsername"), MAX(fe."twitchUsername")) AS name,
                 ${value} AS value
          FROM "ChannelViewer" cv
          JOIN "Streamer" st ON st."id" = cv."streamerId"
          LEFT JOIN "User" u ON u."twitchUserId" = cv."twitchUserId"
          LEFT JOIN LATERAL (
            SELECT f."twitchUsername" FROM "FairnessEntry" f
            WHERE f."twitchUserId" = cv."twitchUserId"
            ORDER BY f."entryTimestamp" DESC LIMIT 1
          ) fe ON true
          WHERE st."isActive" = true
            ${toggle}
            ${q.channel ? Prisma.sql`AND lower(st."twitchUsername") = ${q.channel}` : Prisma.empty}
            AND lower(cv."twitchUserId") <> lower(st."twitchChannelId")
          GROUP BY cv."twitchUserId"
        ) t
        WHERE t.name IS NOT NULL AND t.value > 0
      `,
      extraCols: Prisma.empty,
      tie: Prisma.sql`uid ASC`,
    };
  }

  /** Каналы для фильтра: где были розыгрыши (в т.ч. /draw) + подключённые стримеры */
  async channels() {
    const key = 'lb:v1:channels';
    const cached = await this.redis.get(key).catch(() => null);
    if (cached) return JSON.parse(cached) as unknown;
    const rows = await this.prisma.$queryRaw<
      {
        login: string;
        name: string | null;
        avatar: string | null;
        draws: number;
        registered: boolean;
      }[]
    >`
      WITH d AS (
        SELECT lower(s."channelLogin") AS login,
               (array_agg(s."channelDisplayName" ORDER BY s."startedAt" DESC))[1] AS name,
               (array_agg(s."channelAvatar" ORDER BY s."startedAt" DESC))[1] AS avatar,
               COUNT(*)::int AS draws
        FROM "FairnessSession" s
        WHERE s."channelLogin" <> ''
        GROUP BY lower(s."channelLogin")
      ),
      st AS (
        SELECT lower("twitchUsername") AS login, "twitchChannelName" AS name, "twitchAvatar" AS avatar
        FROM "Streamer" WHERE "isActive" = true
      )
      SELECT COALESCE(d.login, st.login) AS login,
             COALESCE(st.name, d.name) AS name,
             COALESCE(st.avatar, d.avatar) AS avatar,
             COALESCE(d.draws, 0)::int AS draws,
             (st.login IS NOT NULL) AS registered
      FROM d FULL OUTER JOIN st ON st.login = d.login
      ORDER BY registered DESC, draws DESC, login ASC
      LIMIT 500
    `;
    const result = { channels: rows };
    await this.redis.set(key, JSON.stringify(result), CHANNELS_CACHE_SEC).catch(() => undefined);
    return result;
  }

  /** Стримеры с доступом к панели — для главной */
  async streamers() {
    const key = 'lb:v2:streamers';
    const cached = await this.redis.get(key).catch(() => null);
    if (cached) return JSON.parse(cached) as unknown;
    const rows = await this.prisma.$queryRaw<
      {
        channelId: string;
        login: string;
        name: string;
        avatar: string | null;
        since: Date;
        draws: number;
        wins: number;
        participants: number;
      }[]
    >`
      SELECT st."twitchChannelId" AS "channelId",
             lower(st."twitchUsername") AS login,
             st."twitchChannelName" AS name,
             st."twitchAvatar" AS avatar,
             st."createdAt" AS since,
             (SELECT COUNT(*)::int FROM "FairnessSession" s WHERE s."channelId" = st."twitchChannelId") AS draws,
             (SELECT COUNT(*)::int FROM "FairnessRoll" r JOIN "FairnessSession" s ON s."giveawayId" = r."giveawayId"
               WHERE s."channelId" = st."twitchChannelId" AND r."outcome" = 'WON') AS wins,
             (SELECT COUNT(DISTINCT e."twitchUserId")::int FROM "FairnessEntry" e JOIN "FairnessSession" s ON s."giveawayId" = e."giveawayId"
               WHERE s."channelId" = st."twitchChannelId") AS participants
      FROM "Streamer" st
      WHERE st."isActive" = true
        -- Аккаунт бота сайта — не стример, на главной его не показываем
        AND NOT EXISTS (SELECT 1 FROM "BotCredential" b WHERE b."twitchUserId" = st."twitchChannelId")
      ORDER BY draws DESC, st."createdAt" ASC
      LIMIT 200
    `;
    const result = {
      streamers: rows.map((r) => ({ ...r, since: new Date(r.since).toISOString() })),
    };
    await this.redis.set(key, JSON.stringify(result), CHANNELS_CACHE_SEC).catch(() => undefined);
    return result;
  }
}
