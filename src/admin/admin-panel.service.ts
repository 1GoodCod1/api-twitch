import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, StreamerRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { SessionService } from '../auth/services/session.service.js';
import { StreamerAssistantService } from '../auth/streamer-assistant.service.js';
import { GiveawaysService } from '../giveaways/giveaways.service.js';
import {
  DRAND_QUICKNET_CHAIN_INFO,
  DRAND_QUICKNET_MIRRORS,
  drandRoundTimeMs,
} from '../fairness/drand.client.js';
import { requestTimestamp } from '../fairness/timestamp.client.js';
import { AdminAuditService, type AdminActor } from './admin-audit.service.js';

const DAY = 24 * 60 * 60 * 1000;

/** Поля стримера, которые можно показывать (без токенов Twitch). */
const STREAMER_SAFE = {
  id: true,
  twitchChannelId: true,
  twitchChannelName: true,
  twitchUsername: true,
  twitchAvatar: true,
  email: true,
  role: true,
  isActive: true,
  botEnabled: true,
  botWatchtime: true,
  botStreak: true,
  botCommands: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.StreamerSelect;

type HealthItem = { ok: boolean; ms: number | null; detail: string };

/** IP без последнего октета — достаточно, чтобы узнать устройство, и не светить адрес целиком. */
function maskIp(ip: string | undefined): string {
  if (!ip) return '—';
  // IPv4 внутри IPv6 (::ffff:1.2.3.4) показываем как обычный IPv4
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip.includes('.')) return ip.split('.').slice(0, 3).join('.') + '.×';
  if (ip.includes(':')) return ip.split(':').slice(0, 3).join(':') + ':×';
  return ip;
}

function sumAmounts(raw: unknown, onlyViewer = false): number {
  if (!Array.isArray(raw)) return 0;
  return raw.reduce((acc: number, row) => {
    if (!row || typeof row !== 'object') return acc;
    const r = row as { amount?: unknown; who?: unknown };
    if (onlyViewer && r.who === 'streamer') return acc;
    const n = Number(r.amount);
    return Number.isFinite(n) ? acc + n : acc;
  }, 0);
}

@Injectable()
export class AdminPanelService {
  private healthCache: { at: number; value: Record<string, HealthItem> } | null = null;
  private tsaCache: { at: number; value: HealthItem } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly sessions: SessionService,
    private readonly assistants: StreamerAssistantService,
    private readonly giveaways: GiveawaysService,
    private readonly config: ConfigService,
    private readonly audit: AdminAuditService,
  ) {}

  /* ─────────────────────────── Обзор ─────────────────────────── */

  async overview() {
    const now = Date.now();
    const d1 = new Date(now - DAY);
    const d7 = new Date(now - 7 * DAY);
    const d14 = new Date(now - 14 * DAY);

    const [
      streamersTotal,
      streamersActive,
      admins,
      streamersNew7d,
      giveawaysActive,
      giveaways24h,
      participants24h,
      winners24h,
      rerolls24h,
      viewersTotal,
      viewersNew24h,
      rolls24h,
      failed24h,
      publicDrawsActive,
      invitesActive,
      failedRecent,
      giveawaysByDay,
      winnersByDay,
    ] = await Promise.all([
      this.prisma.streamer.count(),
      this.prisma.streamer.count({ where: { isActive: true } }),
      this.prisma.streamer.count({ where: { role: StreamerRole.ADMIN } }),
      this.prisma.streamer.count({ where: { createdAt: { gte: d7 } } }),
      this.prisma.giveaway.count({ where: { status: 'ACTIVE' } }),
      this.prisma.giveaway.count({ where: { createdAt: { gte: d1 } } }),
      this.prisma.participant.count({ where: { createdAt: { gte: d1 } } }),
      this.prisma.winner.count({ where: { wonAt: { gte: d1 } } }),
      this.prisma.winner.count({ where: { status: 'REROLLED', rerolledAt: { gte: d1 } } }),
      this.prisma.user.count(),
      this.prisma.user.count({ where: { createdAt: { gte: d1 } } }),
      this.prisma.fairnessRoll.count({ where: { status: 'COMPLETED', drawnAt: { gte: d1 } } }),
      this.prisma.fairnessRoll.count({ where: { status: 'FAILED', drawnAt: { gte: d1 } } }),
      this.prisma.fairnessSession.count({ where: { source: 'PUBLIC_DRAW', status: 'ACTIVE' } }),
      this.prisma.streamerInvite.count({
        where: { usedAt: null, expiresAt: { gt: new Date(now) } },
      }),
      this.prisma.fairnessRoll.findMany({
        where: { status: 'FAILED' },
        orderBy: { drawnAt: 'desc' },
        take: 8,
        select: {
          giveawayId: true,
          rollIndex: true,
          rejectionReason: true,
          drawnAt: true,
          session: { select: { title: true, channelLogin: true, source: true } },
        },
      }),
      this.prisma.$queryRaw<{ d: string; c: number }[]>`
        SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS d, count(*)::int AS c
        FROM "Giveaway" WHERE "createdAt" >= ${d14} GROUP BY 1`,
      this.prisma.$queryRaw<{ d: string; c: number }[]>`
        SELECT to_char(date_trunc('day', "wonAt"), 'YYYY-MM-DD') AS d, count(*)::int AS c
        FROM "Winner" WHERE "wonAt" >= ${d14} GROUP BY 1`,
    ]);

    const days: { day: string; giveaways: number; winners: number }[] = [];
    const gMap = new Map(giveawaysByDay.map((r) => [r.d, Number(r.c)]));
    const wMap = new Map(winnersByDay.map((r) => [r.d, Number(r.c)]));
    for (let i = 13; i >= 0; i--) {
      const day = new Date(now - i * DAY).toISOString().slice(0, 10);
      days.push({ day, giveaways: gMap.get(day) ?? 0, winners: wMap.get(day) ?? 0 });
    }

    return {
      streamers: { total: streamersTotal, active: streamersActive, admins, new7d: streamersNew7d },
      giveaways: { active: giveawaysActive, last24h: giveaways24h, publicDrawsActive },
      activity: { participants24h, winners24h, rerolls24h },
      viewers: { total: viewersTotal, new24h: viewersNew24h },
      fairness: {
        rolls24h,
        failed24h,
        failedRecent: failedRecent.map((r) => ({
          giveawayId: r.giveawayId,
          rollIndex: r.rollIndex,
          reason: r.rejectionReason,
          at: r.drawnAt,
          title: r.session?.title ?? '',
          channel: r.session?.channelLogin ?? '',
          source: r.session?.source ?? 'STREAMER',
        })),
      },
      invitesActive,
      days,
      security: this.securityFlags(),
    };
  }

  private securityFlags() {
    const adminIds = (this.config.get<string>('ADMIN_TWITCH_IDS') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      adminIdsConfigured: adminIds.length > 0,
      fingerprintValidation:
        (this.config.get<string>('SESSION_FINGERPRINT_VALIDATION') ?? 'true') !== 'false',
      production: (this.config.get<string>('NODE_ENV') ?? process.env.NODE_ENV) === 'production',
    };
  }

  /** Здоровье сервисов. Кэш 30 с, служба меток — 5 мин (каждая проверка ставит настоящую метку). */
  async health(force = false): Promise<Record<string, HealthItem>> {
    if (!force && this.healthCache && Date.now() - this.healthCache.at < 30_000)
      return this.healthCache.value;

    const timed = async (fn: () => Promise<string>): Promise<HealthItem> => {
      const t0 = Date.now();
      try {
        const detail = await fn();
        return { ok: true, ms: Date.now() - t0, detail };
      } catch (error) {
        return {
          ok: false,
          ms: null,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    };

    const [database, redis, drand] = await Promise.all([
      timed(async () => {
        await this.prisma.$queryRaw`SELECT 1`;
        return 'отвечает';
      }),
      timed(async () => {
        const pong = await this.redis.getClient().ping();
        return pong === 'PONG' ? 'отвечает' : String(pong);
      }),
      timed(async () => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        try {
          const res = await fetch(
            `${DRAND_QUICKNET_MIRRORS[0]}/${DRAND_QUICKNET_CHAIN_INFO.hash}/public/latest`,
            {
              signal: ctrl.signal,
            },
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = (await res.json()) as { round?: number };
          if (typeof data.round !== 'number') throw new Error('нет раунда');
          const lag = Math.round((Date.now() - drandRoundTimeMs(data.round)) / 1000);
          if (lag > 30) throw new Error(`последний раунд ${lag} с назад`);
          return `раунд #${data.round}`;
        } finally {
          clearTimeout(timer);
        }
      }),
    ]);

    let tsa =
      this.tsaCache && Date.now() - this.tsaCache.at < 5 * 60_000 ? this.tsaCache.value : null;
    if (!tsa || force) {
      tsa = await timed(async () => {
        const stamp = await requestTimestamp(`strogo-health-${Date.now()}`, {
          perAuthorityMs: 3000,
        });
        if (!stamp) throw new Error('ни одна служба не ответила');
        return stamp.tsa;
      });
      this.tsaCache = { at: Date.now(), value: tsa };
    }

    const value = { database, redis, drand, tsa };
    this.healthCache = { at: Date.now(), value };
    return value;
  }

  /* ─────────────────────────── Стримеры ─────────────────────────── */

  async listStreamers(opts: { search?: string; filter?: string; page?: number; perPage?: number }) {
    const perPage = Math.min(100, Math.max(1, opts.perPage ?? 25));
    const page = Math.max(1, opts.page ?? 1);
    const q = (opts.search ?? '').trim();
    const where: Prisma.StreamerWhereInput = {
      ...(q
        ? {
            OR: [
              { twitchUsername: { contains: q, mode: 'insensitive' } },
              { twitchChannelName: { contains: q, mode: 'insensitive' } },
              { twitchChannelId: q },
              { email: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(opts.filter === 'active' ? { isActive: true } : {}),
      ...(opts.filter === 'disabled' ? { isActive: false } : {}),
      ...(opts.filter === 'admins' ? { role: StreamerRole.ADMIN } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.streamer.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
        select: { ...STREAMER_SAFE, _count: { select: { giveaways: true, winners: true } } },
      }),
      this.prisma.streamer.count({ where }),
    ]);
    const ids = rows.map((r) => r.id);
    const [lastGiveaways, activeGiveaways] = ids.length
      ? await Promise.all([
          this.prisma.giveaway.groupBy({
            by: ['streamerId'],
            where: { streamerId: { in: ids } },
            _max: { createdAt: true },
          }),
          this.prisma.giveaway.groupBy({
            by: ['streamerId'],
            where: { streamerId: { in: ids }, status: 'ACTIVE' },
            _count: { _all: true },
          }),
        ])
      : [[], []];
    const lastMap = new Map(lastGiveaways.map((g) => [g.streamerId, g._max.createdAt]));
    const activeMap = new Map(activeGiveaways.map((g) => [g.streamerId, g._count._all]));
    return {
      items: rows.map(({ _count, ...r }) => ({
        ...r,
        giveawaysCount: _count.giveaways,
        winnersCount: _count.winners,
        activeGiveaways: activeMap.get(r.id) ?? 0,
        lastGiveawayAt: lastMap.get(r.id) ?? null,
      })),
      total,
      page,
      perPage,
    };
  }

  private async getStreamerOrThrow(id: string) {
    const streamer = await this.prisma.streamer.findUnique({
      where: { id },
      select: STREAMER_SAFE,
    });
    if (!streamer) throw new NotFoundException('Стример не найден');
    return streamer;
  }

  async streamerDetail(id: string) {
    const streamer = await this.getStreamerOrThrow(id);
    const [
      assistant,
      invite,
      giveawaysTotal,
      giveawaysActive,
      winnersTotal,
      participantsTotal,
      blockedTotal,
      sitesTotal,
      depositCases,
      recentGiveaways,
      ownerSessions,
      recentAudit,
    ] = await Promise.all([
      this.prisma.streamerAssistant.findUnique({ where: { streamerId: id } }),
      this.prisma.streamerInvite.findFirst({
        where: { usedByStreamerId: id },
        select: { id: true, createdAt: true, usedAt: true, note: true, createdByUserId: true },
      }),
      this.prisma.giveaway.count({ where: { streamerId: id } }),
      this.prisma.giveaway.count({ where: { streamerId: id, status: 'ACTIVE' } }),
      this.prisma.winner.count({ where: { streamerId: id } }),
      this.prisma.participant.count({ where: { giveaway: { streamerId: id } } }),
      this.prisma.streamerBlockedUser.count({ where: { streamerId: id } }),
      this.prisma.streamerSite.count({ where: { streamerId: id } }),
      this.prisma.depositCase.count({ where: { streamerId: id } }),
      this.prisma.giveaway.findMany({
        where: { streamerId: id },
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: {
          id: true,
          title: true,
          status: true,
          type: true,
          createdAt: true,
          _count: { select: { participants: true, winners: true } },
        },
      }),
      this.sessions.getUserSessions(id),
      this.audit.list({ resource: 'streamers', resourceId: id, perPage: 10 }),
    ]);

    const assistantSessions = assistant
      ? await this.sessions.getUserSessions(
          this.assistants.assistantSessionOwnerKey(id, assistant.twitchUserId),
        )
      : [];
    const invitedBy = invite?.createdByUserId
      ? await this.prisma.streamer.findUnique({
          where: { id: invite.createdByUserId },
          select: { id: true, twitchUsername: true },
        })
      : null;

    const mapSession = (who: 'owner' | 'assistant') => (s: (typeof ownerSessions)[number]) => ({
      id: s.sessionId.slice(0, 8),
      who,
      ip: maskIp(s.fingerprint?.ip),
      userAgent: s.fingerprint?.userAgent ?? '',
      createdAt: s.fingerprint?.createdAt ?? s.issuedAt,
      lastUsedAt: s.fingerprint?.lastUsedAt ?? null,
      expiresAt: s.expiresAt,
    });

    return {
      streamer,
      assistant: assistant
        ? {
            twitchUserId: assistant.twitchUserId,
            twitchUsername: assistant.twitchUsername,
            displayName: assistant.displayName,
            twitchAvatar: assistant.twitchAvatar,
            permissions: {
              manageGiveaways: assistant.manageGiveaways,
              manageDeposits: assistant.manageDeposits,
              manageBot: assistant.manageBot,
              manageBlocklist: assistant.manageBlocklist,
            },
            since: assistant.createdAt,
          }
        : null,
      invite: invite ? { ...invite, invitedBy } : null,
      stats: {
        giveawaysTotal,
        giveawaysActive,
        winnersTotal,
        participantsTotal,
        blockedTotal,
        sitesTotal,
        depositCases,
      },
      recentGiveaways: recentGiveaways.map(({ _count, ...g }) => ({
        ...g,
        participants: _count.participants,
        winners: _count.winners,
      })),
      sessions: [
        ...ownerSessions.map(mapSession('owner')),
        ...assistantSessions.map(mapSession('assistant')),
      ],
      audit: recentAudit.items,
    };
  }

  private assertConfirm(expected: string, confirm: unknown) {
    if (typeof confirm !== 'string' || confirm.trim().toLowerCase() !== expected.toLowerCase()) {
      throw new BadRequestException(`Для подтверждения введите ник: ${expected}`);
    }
  }

  private async terminateAllFor(streamerId: string): Promise<number> {
    let count = await this.sessions.terminateAllUserSessions(streamerId);
    const assistant = await this.prisma.streamerAssistant.findUnique({ where: { streamerId } });
    if (assistant) {
      count += await this.sessions.terminateAllUserSessions(
        this.assistants.assistantSessionOwnerKey(streamerId, assistant.twitchUserId),
      );
    }
    return count;
  }

  async setStreamerRole(actor: AdminActor, id: string, role: unknown, confirm: unknown) {
    if (role !== StreamerRole.ADMIN && role !== StreamerRole.STREAMER) {
      throw new BadRequestException('Неизвестная роль');
    }
    const streamer = await this.getStreamerOrThrow(id);
    if (streamer.id === actor.id) throw new ForbiddenException('Свою роль менять нельзя');
    this.assertConfirm(streamer.twitchUsername, confirm);
    if (streamer.role === role) return { streamer, changed: false };
    const updated = await this.prisma.streamer.update({
      where: { id },
      data: { role },
      select: STREAMER_SAFE,
    });
    // Сессии со старыми правами не оставляем
    await this.terminateAllFor(id);
    await this.audit.log(actor, {
      action: role === StreamerRole.ADMIN ? 'grant_admin' : 'revoke_admin',
      resource: 'streamers',
      resourceId: id,
      summary: `@${streamer.twitchUsername}: ${streamer.role} → ${role}`,
      before: { role: streamer.role },
      after: { role },
    });
    const adminIds = (this.config.get<string>('ADMIN_TWITCH_IDS') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      streamer: updated,
      changed: true,
      warning:
        role === StreamerRole.ADMIN &&
        adminIds.length > 0 &&
        !adminIds.includes(streamer.twitchChannelId)
          ? 'Twitch ID не указан в ADMIN_TWITCH_IDS — в админку он не попадёт, пока его туда не добавят'
          : null,
    };
  }

  async setStreamerActive(actor: AdminActor, id: string, isActive: unknown, confirm: unknown) {
    if (typeof isActive !== 'boolean') throw new BadRequestException('isActive: нужно да/нет');
    const streamer = await this.getStreamerOrThrow(id);
    if (streamer.id === actor.id && !isActive)
      throw new ForbiddenException('Себя отключить нельзя');
    this.assertConfirm(streamer.twitchUsername, confirm);
    if (streamer.isActive === isActive) return { streamer, terminated: 0 };
    const updated = await this.prisma.streamer.update({
      where: { id },
      data: { isActive },
      select: STREAMER_SAFE,
    });
    const terminated = isActive ? 0 : await this.terminateAllFor(id);
    await this.audit.log(actor, {
      action: isActive ? 'enable_streamer' : 'disable_streamer',
      resource: 'streamers',
      resourceId: id,
      summary: `@${streamer.twitchUsername} ${isActive ? 'включён' : 'отключён'}${terminated ? `, завершено сессий: ${terminated}` : ''}`,
      before: { isActive: streamer.isActive },
      after: { isActive },
    });
    return { streamer: updated, terminated };
  }

  async logoutStreamerEverywhere(actor: AdminActor, id: string) {
    const streamer = await this.getStreamerOrThrow(id);
    const terminated = await this.terminateAllFor(id);
    await this.audit.log(actor, {
      action: 'logout_everywhere',
      resource: 'streamers',
      resourceId: id,
      summary: `@${streamer.twitchUsername}: завершено сессий: ${terminated}`,
    });
    return { terminated };
  }

  /* ─────────────────────────── Зрители ─────────────────────────── */

  async searchViewers(qRaw: string) {
    const q = qRaw.trim().replace(/^@/, '');
    if (q.length < 2) return { items: [] };
    const byId = /^\d+$/.test(q);
    const nameFilter = byId
      ? { twitchUserId: q }
      : { twitchUsername: { contains: q, mode: 'insensitive' as const } };

    const [participantGroups, users, winnerGroups] = await Promise.all([
      this.prisma.participant.groupBy({
        by: ['twitchUserId', 'twitchUsername'],
        where: nameFilter,
        _count: { _all: true },
        orderBy: { _count: { twitchUserId: 'desc' } },
        take: 30,
      }),
      this.prisma.user.findMany({
        where: nameFilter,
        take: 20,
        select: { twitchUserId: true, twitchUsername: true, twitchAvatar: true, createdAt: true },
      }),
      this.prisma.winner.groupBy({
        by: ['twitchUserId'],
        where: nameFilter,
        _count: { _all: true },
      }),
    ]);

    const map = new Map<
      string,
      {
        twitchUserId: string;
        username: string;
        avatar: string | null;
        participations: number;
        wins: number;
        hasAccount: boolean;
      }
    >();
    for (const g of participantGroups) {
      const cur = map.get(g.twitchUserId);
      if (cur) cur.participations += g._count._all;
      else
        map.set(g.twitchUserId, {
          twitchUserId: g.twitchUserId,
          username: g.twitchUsername,
          avatar: null,
          participations: g._count._all,
          wins: 0,
          hasAccount: false,
        });
    }
    for (const u of users) {
      const cur = map.get(u.twitchUserId);
      if (cur) {
        cur.avatar = u.twitchAvatar;
        cur.hasAccount = true;
      } else {
        map.set(u.twitchUserId, {
          twitchUserId: u.twitchUserId,
          username: u.twitchUsername,
          avatar: u.twitchAvatar,
          participations: 0,
          wins: 0,
          hasAccount: true,
        });
      }
    }
    for (const w of winnerGroups) {
      const cur = map.get(w.twitchUserId);
      if (cur) cur.wins = w._count._all;
    }
    const items = [...map.values()]
      .sort((a, b) => {
        const ql = q.toLowerCase();
        const ea = a.username.toLowerCase() === ql ? 1 : 0;
        const eb = b.username.toLowerCase() === ql ? 1 : 0;
        return eb - ea || b.participations - a.participations;
      })
      .slice(0, 25);
    return { items };
  }

  async viewerDetail(twitchUserId: string) {
    const id = twitchUserId.trim();
    if (!id) throw new BadRequestException('Нужен Twitch ID');
    const [
      user,
      participationsTotal,
      streamersGroups,
      recentParticipations,
      wins,
      blocks,
      channels,
    ] = await Promise.all([
      this.prisma.user.findUnique({
        where: { twitchUserId: id },
        select: {
          id: true,
          twitchUserId: true,
          twitchUsername: true,
          twitchAvatar: true,
          email: true,
          createdAt: true,
        },
      }),
      this.prisma.participant.count({ where: { twitchUserId: id } }),
      this.prisma.participant.groupBy({ by: ['giveawayId'], where: { twitchUserId: id } }),
      this.prisma.participant.findMany({
        where: { twitchUserId: id },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          id: true,
          twitchUsername: true,
          isEligible: true,
          rejectionReason: true,
          entryTimestamp: true,
          giveaway: {
            select: {
              id: true,
              title: true,
              status: true,
              streamer: { select: { id: true, twitchUsername: true } },
            },
          },
        },
      }),
      this.prisma.winner.findMany({
        where: { twitchUserId: id },
        orderBy: { wonAt: 'desc' },
        take: 50,
        select: {
          id: true,
          status: true,
          rerollReason: true,
          wonAt: true,
          responseMessage: true,
          giveaway: { select: { id: true, title: true } },
          streamer: { select: { id: true, twitchUsername: true } },
          depositCases: {
            orderBy: { createdAt: 'asc' },
            select: { deposit: true, currency: true, topups: true, withdrawals: true, site: true },
          },
        },
      }),
      this.prisma.streamerBlockedUser.findMany({
        where: { twitchUserId: id },
        orderBy: { blockedAt: 'desc' },
        select: {
          reason: true,
          blockedAt: true,
          streamer: { select: { id: true, twitchUsername: true } },
        },
      }),
      this.prisma.channelViewer.findMany({
        where: { twitchUserId: id },
        orderBy: { watchtimeMinutes: 'desc' },
        select: {
          watchtimeMinutes: true,
          messagesCount: true,
          currentStreak: true,
          bestStreak: true,
          telegram: true,
          telegramAt: true,
          streamer: { select: { id: true, twitchUsername: true } },
        },
      }),
    ]);

    const username =
      user?.twitchUsername ??
      recentParticipations[0]?.twitchUsername ??
      blocks[0]?.streamer.twitchUsername ??
      id;
    if (
      !user &&
      participationsTotal === 0 &&
      wins.length === 0 &&
      blocks.length === 0 &&
      channels.length === 0
    ) {
      throw new NotFoundException('Зритель не найден');
    }
    const streamerIds = new Set(recentParticipations.map((p) => p.giveaway.streamer.id));
    const winsView = wins.map((w) => {
      // По одному делу на сайт: если на первом не вышло, стример заводит второй, третий
      const payouts = w.depositCases.map((dc) => ({
        site: dc.site,
        currency: dc.currency,
        put: Number(dc.deposit) + sumAmounts(dc.topups),
        out: sumAmounts(dc.withdrawals, true),
      }));
      return {
        id: w.id,
        status: w.status,
        rerollReason: w.rerollReason,
        wonAt: w.wonAt,
        responseMessage: w.responseMessage,
        giveaway: w.giveaway,
        streamer: w.streamer,
        payouts,
      };
    });

    return {
      twitchUserId: id,
      username: user?.twitchUsername ?? (recentParticipations[0]?.twitchUsername || username),
      account: user,
      stats: {
        participations: participationsTotal,
        giveaways: streamersGroups.length,
        streamers: streamerIds.size,
        wins: wins.filter((w) => w.status === 'WON').length,
        rerolls: wins.filter((w) => w.status === 'REROLLED').length,
        blocks: blocks.length,
      },
      recentParticipations,
      wins: winsView,
      blocks,
      channels,
    };
  }

  /* ─────────────────────────── Розыгрыши ─────────────────────────── */

  async listGiveaways(opts: {
    search?: string;
    status?: string;
    streamerId?: string;
    page?: number;
    perPage?: number;
  }) {
    const perPage = Math.min(100, Math.max(1, opts.perPage ?? 25));
    const page = Math.max(1, opts.page ?? 1);
    const q = (opts.search ?? '').trim();
    const statuses = ['PENDING', 'ACTIVE', 'ENDED', 'CANCELLED'] as const;
    const status = statuses.find((s) => s === opts.status);
    const where: Prisma.GiveawayWhereInput = {
      ...(status ? { status } : {}),
      ...(opts.streamerId ? { streamerId: opts.streamerId } : {}),
      ...(q
        ? {
            OR: [
              { title: { contains: q, mode: 'insensitive' } },
              { streamer: { twitchUsername: { contains: q, mode: 'insensitive' } } },
              { id: q },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.giveaway.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
        select: {
          id: true,
          title: true,
          status: true,
          type: true,
          winnersCount: true,
          startedAt: true,
          endedAt: true,
          createdAt: true,
          streamer: { select: { id: true, twitchUsername: true } },
          _count: { select: { participants: true, winners: true } },
        },
      }),
      this.prisma.giveaway.count({ where }),
    ]);
    return {
      items: rows.map(({ _count, ...g }) => ({
        ...g,
        participants: _count.participants,
        winners: _count.winners,
      })),
      total,
      page,
      perPage,
    };
  }

  async giveawayDetail(id: string) {
    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        type: true,
        duration: true,
        winnersCount: true,
        settings: true,
        startedAt: true,
        endedAt: true,
        createdAt: true,
        streamer: { select: { id: true, twitchUsername: true, twitchAvatar: true } },
        rules: true,
      },
    });
    if (!giveaway) throw new NotFoundException('Розыгрыш не найден');
    const [participantsTotal, eligibleTotal, participants, winners, fairness] = await Promise.all([
      this.prisma.participant.count({ where: { giveawayId: id } }),
      this.prisma.participant.count({ where: { giveawayId: id, isEligible: true } }),
      this.prisma.participant.findMany({
        where: { giveawayId: id },
        orderBy: { entryTimestamp: 'desc' },
        take: 40,
        select: {
          twitchUserId: true,
          twitchUsername: true,
          isEligible: true,
          rejectionReason: true,
          entryTimestamp: true,
          entryWeight: true,
        },
      }),
      this.prisma.winner.findMany({
        where: { giveawayId: id },
        orderBy: { wonAt: 'asc' },
        select: {
          id: true,
          twitchUserId: true,
          twitchUsername: true,
          status: true,
          rerollReason: true,
          wonAt: true,
          responseMessage: true,
          respondedAt: true,
        },
      }),
      this.prisma.fairnessSession.findUnique({
        where: { giveawayId: id },
        select: {
          seedRevealed: true,
          status: true,
          _count: { select: { rolls: true } },
        },
      }),
    ]);
    const failedRolls = fairness
      ? await this.prisma.fairnessRoll.count({ where: { giveawayId: id, status: 'FAILED' } })
      : 0;
    return {
      giveaway,
      stats: { participantsTotal, eligibleTotal },
      participants,
      winners,
      fairness: fairness
        ? {
            seedRevealed: fairness.seedRevealed,
            status: fairness.status,
            rolls: fairness._count.rolls,
            failedRolls,
          }
        : null,
    };
  }

  async endGiveaway(actor: AdminActor, id: string, mode: 'end' | 'cancel') {
    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        status: true,
        streamerId: true,
        streamer: { select: { twitchUsername: true } },
      },
    });
    if (!giveaway) throw new NotFoundException('Розыгрыш не найден');
    if (giveaway.status !== 'ACTIVE' && giveaway.status !== 'PENDING') {
      throw new BadRequestException('Розыгрыш уже завершён');
    }
    const result =
      mode === 'end'
        ? await this.giveaways.end(id, giveaway.streamerId)
        : await this.giveaways.cancel(id, giveaway.streamerId);
    await this.audit.log(actor, {
      action: mode === 'end' ? 'end_giveaway' : 'cancel_giveaway',
      resource: 'giveaways',
      resourceId: id,
      summary: `«${giveaway.title}» у @${giveaway.streamer.twitchUsername}: ${giveaway.status} → ${result.status}`,
      before: { status: giveaway.status },
      after: { status: result.status },
    });
    return { status: result.status };
  }

  /* ─────────────────────────── Приглашения ─────────────────────────── */

  async listInvites() {
    const rows = await this.prisma.streamerInvite.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        token: true,
        note: true,
        expiresAt: true,
        usedAt: true,
        createdAt: true,
        createdByUserId: true,
        usedByStreamer: { select: { id: true, twitchUsername: true, twitchAvatar: true } },
      },
    });
    const creatorIds = [
      ...new Set(rows.map((r) => r.createdByUserId).filter((v): v is string => !!v)),
    ];
    const creators = creatorIds.length
      ? await this.prisma.streamer.findMany({
          where: { id: { in: creatorIds } },
          select: { id: true, twitchUsername: true },
        })
      : [];
    const creatorMap = new Map(creators.map((c) => [c.id, c.twitchUsername]));
    const now = Date.now();
    return rows.map((r) => ({
      ...r,
      createdBy: r.createdByUserId ? (creatorMap.get(r.createdByUserId) ?? null) : null,
      state: r.usedByStreamer
        ? ('used' as const)
        : r.usedAt
          ? ('revoked' as const)
          : r.expiresAt.getTime() < now
            ? ('expired' as const)
            : ('active' as const),
    }));
  }
}
