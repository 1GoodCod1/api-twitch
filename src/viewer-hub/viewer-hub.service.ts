import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { maskTradeUrl } from '../common/steam-trade-url.js';
import { WatchtimeService } from '../rules-engine/watchtime.service.js';
import { ViewerStatsService } from '../rules-engine/viewer-stats.service.js';

/**
 * Сводка для кабинета зрителя: что требует действия, раздачи скинов, статистика по каналам.
 * Всё — только про самого зрителя; трейд-ссылка наружу уходит маской.
 */
@Injectable()
export class ViewerHubService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly watchtime: WatchtimeService,
    private readonly viewerStats: ViewerStatsService,
  ) {}

  /**
   * На каких эфирах зритель сидит прямо сейчас (по последней проверке чата, раз в минуту)
   * и сколько у него всего времени на этих каналах — для живого счётчика в кабинете.
   */
  async watching(twitchUserId: string) {
    const now = await this.watchtime.watchingNow(twitchUserId);
    if (now.length === 0) return { serverNow: Date.now(), items: [] };
    const streamers = await this.prisma.streamer.findMany({
      where: { twitchChannelId: { in: now.map((w) => w.channelId) } },
      select: {
        id: true,
        twitchChannelId: true,
        twitchUsername: true,
        twitchChannelName: true,
        twitchAvatar: true,
      },
    });
    const viewers = await this.prisma.channelViewer.findMany({
      where: { twitchUserId, streamerId: { in: streamers.map((s) => s.id) } },
      select: { streamerId: true, watchtimeMinutes: true, currentStreak: true },
    });
    const items = await Promise.all(
      now.map(async (w) => {
        const s = streamers.find((x) => x.twitchChannelId === w.channelId);
        if (!s) return null;
        const cv = viewers.find((v) => v.streamerId === s.id);
        const pending = await this.viewerStats.pendingSec(w.channelId, twitchUserId);
        return {
          channelId: w.channelId,
          login: s.twitchUsername,
          name: s.twitchChannelName || s.twitchUsername,
          avatar: s.twitchAvatar,
          title: w.title,
          since: w.since,
          streamStartedAt: w.streamStartedAt,
          totalSec: (cv?.watchtimeMinutes ?? 0) * 60 + pending,
          streak: cv?.currentStreak ?? 0,
        };
      }),
    );
    return { serverNow: Date.now(), items: items.filter((x) => x !== null) };
  }

  /**
   * Подробная статистика зрителя: по каждому каналу (участия, победы, время, сообщения, серии),
   * активность за 30 дней и его собственные последние сообщения в чатах.
   * Источник участий и побед — сертификаты честности: там все виды розыгрышей (панель, отбор, раздачи).
   */
  async stats(twitchUserId: string) {
    const since = new Date(Date.now() - 29 * 86_400_000);
    since.setHours(0, 0, 0, 0);

    const [
      entriesByChannel,
      winsByChannel,
      bySource,
      entriesDaily,
      winsDaily,
      msgDaily,
      channelViewers,
      recentMessages,
      msgByChannel,
    ] = await Promise.all([
      this.prisma.$queryRaw<
        {
          login: string;
          name: string;
          avatar: string | null;
          entries: bigint;
          first: Date;
          last: Date;
        }[]
      >`
          SELECT s."channelLogin" AS login, MAX(s."channelDisplayName") AS name, MAX(s."channelAvatar") AS avatar,
                 COUNT(*) AS entries, MIN(e."entryTimestamp") AS first, MAX(e."entryTimestamp") AS last
          FROM "FairnessEntry" e JOIN "FairnessSession" s ON s."giveawayId" = e."giveawayId"
          WHERE e."twitchUserId" = ${twitchUserId}
          GROUP BY s."channelLogin"`,
      this.prisma.$queryRaw<{ login: string; wins: bigint; rerolls: bigint }[]>`
          SELECT s."channelLogin" AS login,
                 COUNT(*) FILTER (WHERE r.outcome = 'WON') AS wins,
                 COUNT(*) FILTER (WHERE r.outcome <> 'WON') AS rerolls
          FROM "FairnessRoll" r JOIN "FairnessSession" s ON s."giveawayId" = r."giveawayId"
          WHERE r."winnerTwitchUserId" = ${twitchUserId}
          GROUP BY s."channelLogin"`,
      this.prisma.$queryRaw<{ source: string; entries: bigint }[]>`
          SELECT s.source::text AS source, COUNT(*) AS entries
          FROM "FairnessEntry" e JOIN "FairnessSession" s ON s."giveawayId" = e."giveawayId"
          WHERE e."twitchUserId" = ${twitchUserId}
          GROUP BY s.source`,
      this.prisma.$queryRaw<{ day: Date; n: bigint }[]>`
          SELECT date_trunc('day', "entryTimestamp") AS day, COUNT(*) AS n FROM "FairnessEntry"
          WHERE "twitchUserId" = ${twitchUserId} AND "entryTimestamp" >= ${since} GROUP BY 1`,
      this.prisma.$queryRaw<{ day: Date; n: bigint }[]>`
          SELECT date_trunc('day', "drawnAt") AS day, COUNT(*) AS n FROM "FairnessRoll"
          WHERE "winnerTwitchUserId" = ${twitchUserId} AND outcome = 'WON' AND "drawnAt" >= ${since} GROUP BY 1`,
      this.prisma.$queryRaw<{ day: Date; n: bigint }[]>`
          SELECT date_trunc('day', "timestamp") AS day, COUNT(*) AS n FROM "ChatMessage"
          WHERE "twitchUserId" = ${twitchUserId} AND "timestamp" >= ${since} GROUP BY 1`,
      this.prisma.channelViewer.findMany({
        where: { twitchUserId },
        select: {
          watchtimeMinutes: true,
          messagesCount: true,
          currentStreak: true,
          bestStreak: true,
          updatedAt: true,
          streamer: {
            select: {
              twitchUsername: true,
              twitchChannelName: true,
              twitchAvatar: true,
              twitchChannelId: true,
            },
          },
        },
      }),
      this.prisma.chatMessage.findMany({
        where: { twitchUserId },
        orderBy: { timestamp: 'desc' },
        take: 80,
        select: { id: true, message: true, timestamp: true, channelId: true },
      }),
      this.prisma.chatMessage.groupBy({
        by: ['channelId'],
        where: { twitchUserId },
        _count: { _all: true },
      }),
    ]);

    // Канал → логин: сначала зарегистрированные стримеры, потом сессии розыгрышей
    const channelIds = [
      ...new Set([
        ...recentMessages.map((m) => m.channelId),
        ...msgByChannel.map((m) => m.channelId),
      ]),
    ];
    const [streamers, sessions] = await Promise.all([
      this.prisma.streamer.findMany({
        where: { twitchChannelId: { in: channelIds } },
        select: {
          twitchChannelId: true,
          twitchUsername: true,
          twitchChannelName: true,
          twitchAvatar: true,
        },
      }),
      this.prisma.fairnessSession.findMany({
        where: { channelId: { in: channelIds } },
        distinct: ['channelId'],
        select: {
          channelId: true,
          channelLogin: true,
          channelDisplayName: true,
          channelAvatar: true,
        },
      }),
    ]);
    const byChannelId = new Map<string, { login: string; name: string; avatar: string | null }>();
    for (const s of sessions)
      byChannelId.set(s.channelId, {
        login: s.channelLogin,
        name: s.channelDisplayName || s.channelLogin,
        avatar: s.channelAvatar,
      });
    for (const s of streamers)
      byChannelId.set(s.twitchChannelId, {
        login: s.twitchUsername,
        name: s.twitchChannelName || s.twitchUsername,
        avatar: s.twitchAvatar,
      });

    type Row = {
      login: string;
      name: string;
      avatar: string | null;
      entries: number;
      wins: number;
      rerolls: number;
      watchMinutes: number;
      messages: number;
      archivedMessages: number;
      currentStreak: number;
      bestStreak: number;
      lastSeen: Date | null;
    };
    const rows = new Map<string, Row>();
    const row = (login: string, name?: string, avatar?: string | null): Row => {
      const key = login.toLowerCase();
      let r = rows.get(key);
      if (!r) {
        r = {
          login: key,
          name: name || login,
          avatar: avatar ?? null,
          entries: 0,
          wins: 0,
          rerolls: 0,
          watchMinutes: 0,
          messages: 0,
          archivedMessages: 0,
          currentStreak: 0,
          bestStreak: 0,
          lastSeen: null,
        };
        rows.set(key, r);
      }
      if (avatar && !r.avatar) r.avatar = avatar;
      return r;
    };
    const later = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a > b ? a : b);
    for (const e of entriesByChannel) {
      const r = row(e.login, e.name, e.avatar);
      r.entries = Number(e.entries);
      r.lastSeen = later(r.lastSeen, e.last);
    }
    for (const w of winsByChannel) {
      const r = row(w.login);
      r.wins = Number(w.wins);
      r.rerolls = Number(w.rerolls);
    }
    for (const c of channelViewers) {
      const r = row(
        c.streamer.twitchUsername,
        c.streamer.twitchChannelName || c.streamer.twitchUsername,
        c.streamer.twitchAvatar,
      );
      r.watchMinutes = c.watchtimeMinutes;
      r.messages = c.messagesCount;
      r.currentStreak = c.currentStreak;
      r.bestStreak = c.bestStreak;
      r.lastSeen = later(r.lastSeen, c.updatedAt);
    }
    for (const m of msgByChannel) {
      const ch = byChannelId.get(m.channelId);
      if (!ch) continue;
      const r = row(ch.login, ch.name, ch.avatar);
      r.archivedMessages = m._count._all;
    }

    const days: { day: string; entries: number; wins: number; messages: number }[] = [];
    const key = (d: Date) => d.toISOString().slice(0, 10);
    const toMap = (list: { day: Date; n: bigint }[]) =>
      new Map(list.map((x) => [key(new Date(x.day)), Number(x.n)]));
    const [em, wm, mm] = [toMap(entriesDaily), toMap(winsDaily), toMap(msgDaily)];
    for (let i = 0; i < 30; i++) {
      const d = new Date(since.getTime() + i * 86_400_000);
      const k = key(d);
      days.push({
        day: k,
        entries: em.get(k) ?? 0,
        wins: wm.get(k) ?? 0,
        messages: mm.get(k) ?? 0,
      });
    }

    const channels = [...rows.values()];
    const entries = channels.reduce((s, r) => s + r.entries, 0);
    const wins = channels.reduce((s, r) => s + r.wins, 0);
    return {
      totals: {
        entries,
        wins,
        rerolls: channels.reduce((s, r) => s + r.rerolls, 0),
        winRate: entries > 0 ? Math.round((wins / entries) * 1000) / 10 : 0,
        watchMinutes: channels.reduce((s, r) => s + r.watchMinutes, 0),
        messages: channels.reduce((s, r) => s + Math.max(r.messages, r.archivedMessages), 0),
        channels: channels.length,
        bestStreak: channels.reduce((m, r) => Math.max(m, r.bestStreak), 0),
      },
      bySource: Object.fromEntries(bySource.map((s) => [s.source, Number(s.entries)])),
      channels,
      days,
      recentMessages: recentMessages.map((m) => ({
        id: m.id,
        message: m.message,
        timestamp: m.timestamp,
        channel: byChannelId.get(m.channelId) ?? null,
      })),
    };
  }

  async overview(userId: string, twitchUserId: string) {
    const now = new Date();
    const [user, pending, skinEntries, skinWins, channels] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { steamTradeUrl: true, twitchCreatedAt: true },
      }),
      // Победы, на которые стример ждёт ответа
      this.prisma.winner.findMany({
        where: {
          twitchUserId,
          status: 'WON',
          respondedAt: null,
          winnerToken: { not: null },
          OR: [{ responseTimeout: null }, { responseTimeout: { gt: now } }],
        },
        orderBy: { wonAt: 'desc' },
        take: 10,
        select: {
          id: true,
          wonAt: true,
          responseTimeout: true,
          winnerToken: true,
          giveaway: { select: { title: true } },
          streamer: {
            select: { twitchUsername: true, twitchChannelName: true, twitchAvatar: true },
          },
        },
      }),
      this.prisma.skinDropEntry.findMany({
        where: { twitchUserId },
        orderBy: { joinedAt: 'desc' },
        take: 60,
        select: {
          joinedAt: true,
          drop: {
            select: {
              id: true,
              slug: true,
              title: true,
              skinName: true,
              skinImage: true,
              rarityColor: true,
              exterior: true,
              statTrak: true,
              price: true,
              copies: true,
              status: true,
              endsAt: true,
              entriesCount: true,
              streamer: {
                select: { twitchUsername: true, twitchChannelName: true, twitchAvatar: true },
              },
            },
          },
        },
      }),
      this.prisma.skinDropWinner.findMany({
        where: { twitchUserId, status: 'WON' },
        orderBy: { drawnAt: 'desc' },
        take: 60,
        select: {
          dropId: true,
          copyIndex: true,
          delivered: true,
          deliveredAt: true,
          drawnAt: true,
        },
      }),
      this.prisma.channelViewer.findMany({
        where: { twitchUserId },
        orderBy: { watchtimeMinutes: 'desc' },
        take: 60,
        select: {
          watchtimeMinutes: true,
          messagesCount: true,
          currentStreak: true,
          bestStreak: true,
          updatedAt: true,
          streamer: {
            select: { twitchUsername: true, twitchChannelName: true, twitchAvatar: true },
          },
        },
      }),
    ]);

    const winByDrop = new Map(skinWins.map((w) => [w.dropId, w]));
    const streamerView = (s: {
      twitchUsername: string;
      twitchChannelName: string | null;
      twitchAvatar: string | null;
    }) => ({
      login: s.twitchUsername,
      name: s.twitchChannelName || s.twitchUsername,
      avatar: s.twitchAvatar,
    });

    const skinDrops = skinEntries.map((e) => {
      const d = e.drop;
      const win = winByDrop.get(d.id);
      return {
        slug: d.slug,
        title: d.title,
        skinName: d.skinName,
        skinImage: d.skinImage,
        rarityColor: d.rarityColor,
        exterior: d.exterior,
        statTrak: d.statTrak,
        price: d.price,
        copies: d.copies,
        status: d.status,
        endsAt: d.endsAt,
        entriesCount: d.entriesCount,
        joinedAt: e.joinedAt,
        streamer: streamerView(d.streamer),
        won: win
          ? { copyIndex: win.copyIndex, delivered: win.delivered, deliveredAt: win.deliveredAt }
          : null,
      };
    });

    const totals = {
      skinEntered: skinDrops.length,
      skinWon: skinDrops.filter((d) => d.won).length,
      watchMinutes: channels.reduce((s, c) => s + c.watchtimeMinutes, 0),
      messages: channels.reduce((s, c) => s + c.messagesCount, 0),
      bestStreak: channels.reduce((m, c) => Math.max(m, c.bestStreak), 0),
      channels: channels.length,
    };

    return {
      trade: maskTradeUrl(user?.steamTradeUrl),
      twitchCreatedAt: user?.twitchCreatedAt ?? null,
      attention: {
        responses: pending.map((w) => ({
          id: w.id,
          title: w.giveaway.title,
          wonAt: w.wonAt,
          deadline: w.responseTimeout,
          token: w.winnerToken,
          streamer: streamerView(w.streamer),
        })),
        // Выигранные скины, которые ещё не отправлены
        skinsOnTheWay: skinDrops.filter((d) => d.won && !d.won.delivered),
      },
      skinDrops,
      channels: channels.map((c) => ({
        watchMinutes: c.watchtimeMinutes,
        messages: c.messagesCount,
        currentStreak: c.currentStreak,
        bestStreak: c.bestStreak,
        updatedAt: c.updatedAt,
        streamer: streamerView(c.streamer),
      })),
      totals,
    };
  }
}
