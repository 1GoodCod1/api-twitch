import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import type { PoolCandidateInput } from './fairness-crypto.util.js';
import {
  LUCK_BALANCE_VERSION,
  chancePpm,
  computeLuck,
  luckConfigFor,
  normalizeLuckMode,
  parseLuckConfig,
  winsDistribution,
  winsTail,
  type LuckBalanceConfig,
  type LuckEvent,
  type LuckInputs,
  type LuckMode,
} from './luck-balance.util.js';

/** Что пишем в FairnessEntry рядом с итоговым весом */
export interface LuckEntryMeta {
  baseWeight: number;
  luckPermille: number;
  luckScoreMilli: number;
  luckInputs: LuckInputs;
}

/** Источники, чьи победы считаются: публичный /draw может запустить кто угодно — его не берём */
const COUNTED_SOURCES = ['STREAMER', 'SKIN_DROP'] as const;
const ID_CHUNK = 5000;
const DAY = 24 * 3600 * 1000;

interface SessionAgg {
  t: number;
  winners: number;
  totalTickets: number;
  won: Set<string>;
  skip: Set<string>;
}

/** Билеты зрителя по балансу удачи — для карточки «твои билеты» */
export interface LuckPreview {
  mode: LuckMode;
  /** true — список закрыт, цифры окончательные */
  final: boolean;
  baseWeight: number;
  /** Сколько билетов было бы без баланса (обычно 100) */
  normalWeight: number;
  weight: number;
  factorPermille: number;
  /** Побед на канале за окно памяти */
  recentWins: number;
  lastWinAt: string | null;
  /** Когда билеты вернутся к обычным, если сейчас меньше */
  normalAt: string | null;
  windowDays: number;
}

export interface CalibrationViewer {
  twitchUserId: string;
  username: string;
  participations: number;
  wins: number;
  expected: number;
  /** P(побед ≥ wins | ожидание) — чем меньше, тем «удачливее» */
  pValue: number;
  anomaly: boolean;
}

export interface ChannelCalibration {
  channel: string | null;
  days: number;
  sessions: number;
  balancedSessions: number;
  viewers: number;
  wins: number;
  expectedWins: number;
  /** Сколько зрителей с k победами: факт и ожидание при честном рандоме (k = 0..4, 4 = «4+») */
  histogram: Array<{ k: number; actual: number; expected: number }>;
  topWinners: CalibrationViewer[];
  anomalies: number;
  /** Самая «маловероятная» серия среди всех зрителей — с поправкой на число зрителей */
  worstPValue: number;
  generatedAt: string;
}

@Injectable()
export class LuckBalanceService {
  private readonly logger = new Logger(LuckBalanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Конфиг баланса для сессии. Выбирается один раз — при первой фиксации пула — и хранится
   * в FairnessSession.luckBalance; дальше режим розыгрыша уже не меняется.
   */
  async resolveConfig(
    giveawayId: string,
    poolIsEmpty: boolean,
  ): Promise<{ cfg: LuckBalanceConfig; channelId: string } | null> {
    const session = await this.prisma.fairnessSession.findUnique({
      where: { giveawayId },
      select: { source: true, channelId: true, luckBalance: true },
    });
    if (!session) return null;

    const stored = session.luckBalance as Record<string, unknown> | null;
    if (stored && typeof stored === 'object' && stored.version === LUCK_BALANCE_VERSION) {
      const cfg = parseLuckConfig(stored);
      return cfg ? { cfg, channelId: session.channelId } : null;
    }

    // Пул уже был зафиксирован до появления баланса — оставляем как было, чтобы веса не разъехались
    let mode: LuckMode = 'off';
    if (poolIsEmpty) {
      if (session.source === 'STREAMER') {
        const g = await this.prisma.giveaway.findUnique({
          where: { id: giveawayId },
          select: { settings: true },
        });
        const s = (g?.settings as Record<string, unknown> | null) ?? {};
        mode = normalizeLuckMode(s.luckBalance, 'off');
      } else if (session.source === 'SKIN_DROP') {
        const d = await this.prisma.skinDrop.findUnique({
          where: { id: giveawayId },
          select: { luckMode: true },
        });
        mode = normalizeLuckMode(d?.luckMode, 'off');
      }
    }

    const cfg = luckConfigFor(mode);
    await this.prisma.fairnessSession
      .update({
        where: { giveawayId },
        data: { luckBalance: cfg ? { ...cfg } : { version: LUCK_BALANCE_VERSION, mode: 'off' } },
      })
      .catch(() => undefined);
    return cfg ? { cfg, channelId: session.channelId } : null;
  }

  /** Тот же выбор режима, но без записи в сессию — для предпросмотра, пока список не закрыт */
  private async peekConfig(
    giveawayId: string,
  ): Promise<{ cfg: LuckBalanceConfig | null; channelId: string } | null> {
    const session = await this.prisma.fairnessSession.findUnique({
      where: { giveawayId },
      select: { source: true, channelId: true, luckBalance: true, totalParticipants: true },
    });
    if (session) {
      const stored = session.luckBalance as Record<string, unknown> | null;
      if (stored && typeof stored === 'object' && stored.version === LUCK_BALANCE_VERSION) {
        return { cfg: parseLuckConfig(stored), channelId: session.channelId };
      }
      if (session.totalParticipants > 0) return { cfg: null, channelId: session.channelId };
    }
    // Розыгрыш стримера может ещё не иметь сессии — смотрим на сам розыгрыш
    const g = await this.prisma.giveaway.findUnique({
      where: { id: giveawayId },
      select: { settings: true, streamer: { select: { twitchChannelId: true } } },
    });
    if (g) {
      const s = (g.settings as Record<string, unknown> | null) ?? {};
      return {
        cfg: luckConfigFor(normalizeLuckMode(s.luckBalance, 'off')),
        channelId: g.streamer.twitchChannelId,
      };
    }
    const d = await this.prisma.skinDrop.findUnique({
      where: { id: giveawayId },
      select: { luckMode: true, streamer: { select: { twitchChannelId: true } } },
    });
    if (d)
      return {
        cfg: luckConfigFor(normalizeLuckMode(d.luckMode, 'off')),
        channelId: d.streamer.twitchChannelId,
      };
    return null;
  }

  /**
   * Билеты зрителя по балансу удачи — понятным языком для интерфейса.
   * Если список уже закрыт, отдаёт зафиксированные цифры (final), иначе — предварительный расчёт на сейчас.
   */
  async preview(
    giveawayId: string,
    twitchUserId: string,
    baseWeight = 1,
  ): Promise<LuckPreview | null> {
    const uid = (twitchUserId || '').trim();
    if (!giveawayId || !uid) return null;
    const resolved = await this.peekConfig(giveawayId);
    if (!resolved) return null;
    const base = Math.max(1, Math.floor(baseWeight) || 1);
    const { cfg, channelId } = resolved;
    if (!cfg) {
      return {
        mode: 'off',
        final: false,
        baseWeight: base,
        normalWeight: base,
        weight: base,
        factorPermille: 1000,
        recentWins: 0,
        lastWinAt: null,
        normalAt: null,
        windowDays: 0,
      };
    }

    const frozen = await this.prisma.fairnessEntry.findUnique({
      where: { giveawayId_twitchUserId: { giveawayId, twitchUserId: uid } },
      select: { entryWeight: true, baseWeight: true, luckPermille: true, luckInputs: true },
    });

    let inputs: LuckInputs;
    let final = false;
    let entryBase = base;
    if (frozen && frozen.luckPermille != null) {
      const raw = (frozen.luckInputs ?? {}) as Partial<LuckInputs>;
      inputs = { asOf: Number(raw.asOf) || 0, events: Array.isArray(raw.events) ? raw.events : [] };
      final = true;
      entryBase = frozen.baseWeight ?? base;
    } else {
      const nowMs = Date.now();
      const history = await this.loadHistory(channelId, giveawayId, [uid], nowMs, cfg);
      inputs = {
        asOf: Math.floor(nowMs / 1000),
        events: (history.get(uid) ?? []).slice(0, cfg.maxEvents),
      };
    }

    const r = computeLuck(inputs, entryBase, cfg);
    const winsInWindow = inputs.events.filter(
      (e) => e.w === 1 && inputs.asOf - e.t < cfg.windowHours * 3600,
    );
    const lastWin = winsInWindow.reduce((m, e) => Math.max(m, e.t), 0);
    const latestPenalty = winsInWindow.reduce(
      (m, e) => Math.max(m, e.t + cfg.windowHours * 3600),
      0,
    );
    return {
      mode: cfg.mode,
      final,
      baseWeight: entryBase,
      normalWeight: entryBase * cfg.ticketUnit,
      weight: final && frozen ? frozen.entryWeight : r.weight,
      factorPermille: r.factorPermille,
      recentWins: winsInWindow.length,
      lastWinAt: lastWin ? new Date(lastWin * 1000).toISOString() : null,
      normalAt:
        r.factorPermille < 1000 && latestPenalty
          ? new Date(latestPenalty * 1000).toISOString()
          : null,
      windowDays: cfg.windowHours / 24,
    };
  }

  /**
   * Пересчитывает веса кандидатов по их истории на канале.
   * Возвращает null, если баланс в этом розыгрыше выключен — тогда веса не трогаем.
   */
  async apply(
    giveawayId: string,
    candidates: readonly PoolCandidateInput[],
    poolIsEmpty: boolean,
  ): Promise<{ candidates: PoolCandidateInput[]; meta: Map<string, LuckEntryMeta> } | null> {
    if (candidates.length === 0) return null;
    const resolved = await this.resolveConfig(giveawayId, poolIsEmpty).catch((err) => {
      this.logger.warn(`Баланс удачи ${giveawayId}: ${err instanceof Error ? err.message : err}`);
      return null;
    });
    if (!resolved) return null;
    const { cfg, channelId } = resolved;

    const asOfMs = Date.now();
    const asOf = Math.floor(asOfMs / 1000);
    const keyOf = (c: PoolCandidateInput) =>
      (c.twitchUserId || '').trim() || (c.twitchUsername || '').trim().toLowerCase();
    const ids = [...new Set(candidates.map(keyOf).filter(Boolean))];
    const history = await this.loadHistory(channelId, giveawayId, ids, asOfMs, cfg);

    const meta = new Map<string, LuckEntryMeta>();
    const out = candidates.map((c) => {
      const key = keyOf(c);
      const events = (history.get(key) ?? []).slice(0, cfg.maxEvents);
      const base = Math.max(1, Math.floor(Number(c.entryWeight) || 1));
      const inputs: LuckInputs = { asOf, events };
      const r = computeLuck(inputs, base, cfg);
      meta.set(key, {
        baseWeight: base,
        luckPermille: r.factorPermille,
        luckScoreMilli: r.scoreMilli,
        luckInputs: inputs,
      });
      return { ...c, entryWeight: r.weight };
    });
    return { candidates: out, meta };
  }

  /** События по зрителям, самые свежие первыми */
  private async loadHistory(
    channelId: string,
    excludeGiveawayId: string,
    twitchUserIds: string[],
    asOfMs: number,
    cfg: LuckBalanceConfig,
  ): Promise<Map<string, LuckEvent[]>> {
    const out = new Map<string, LuckEvent[]>();
    if (!channelId || twitchUserIds.length === 0) return out;
    const since = new Date(asOfMs - cfg.windowHours * 3600 * 1000);
    const sessions = await this.loadSessions(channelId, since, excludeGiveawayId);
    if (sessions.size === 0) return out;

    const sessionIds = [...sessions.keys()];
    for (let i = 0; i < twitchUserIds.length; i += ID_CHUNK) {
      const chunk = twitchUserIds.slice(i, i + ID_CHUNK);
      const rows = await this.prisma.fairnessEntry.findMany({
        where: { giveawayId: { in: sessionIds }, twitchUserId: { in: chunk }, isEligible: true },
        select: { giveawayId: true, twitchUserId: true, entryWeight: true },
      });
      for (const row of rows) {
        const s = sessions.get(row.giveawayId);
        if (!s || s.skip.has(row.twitchUserId)) continue;
        const ev: LuckEvent = {
          g: row.giveawayId,
          t: s.t,
          c: chancePpm(s.winners, row.entryWeight, s.totalTickets),
          w: s.won.has(row.twitchUserId) ? 1 : 0,
        };
        const list = out.get(row.twitchUserId);
        if (list) list.push(ev);
        else out.set(row.twitchUserId, [ev]);
      }
    }
    for (const list of out.values()) list.sort((a, b) => b.t - a.t || (a.g < b.g ? -1 : 1));
    return out;
  }

  /** Розыгрыши канала с выданными призами: время, число победителей, билеты, кто выиграл */
  private async loadSessions(
    channelId: string | null,
    since: Date,
    excludeGiveawayId?: string,
  ): Promise<Map<string, SessionAgg>> {
    const rolls = await this.prisma.fairnessRoll.findMany({
      where: {
        status: 'COMPLETED',
        outcome: { in: ['WON', 'REROLLED', 'BLOCKED', 'REJECTED_BY_RULES'] },
        drawnAt: { gte: since },
        ...(excludeGiveawayId ? { giveawayId: { not: excludeGiveawayId } } : {}),
        session: {
          source: { in: [...COUNTED_SOURCES] },
          ...(channelId ? { channelId } : {}),
        },
      },
      select: {
        giveawayId: true,
        winnerTwitchUserId: true,
        outcome: true,
        drawnAt: true,
        totalTickets: true,
      },
    });

    const map = new Map<string, SessionAgg>();
    for (const r of rolls) {
      let s = map.get(r.giveawayId);
      if (!s) {
        s = {
          t: Number.MAX_SAFE_INTEGER,
          winners: 0,
          totalTickets: 0,
          won: new Set(),
          skip: new Set(),
        };
        map.set(r.giveawayId, s);
      }
      s.totalTickets = Math.max(s.totalTickets, r.totalTickets);
      if (r.outcome === 'WON') {
        s.winners += 1;
        s.won.add(r.winnerTwitchUserId);
        s.t = Math.min(s.t, Math.floor(r.drawnAt.getTime() / 1000));
      } else {
        // Приз не получил (переброшен, заблокирован, не прошёл правила) — это участие не считаем вовсе
        s.skip.add(r.winnerTwitchUserId);
      }
    }
    for (const [id, s] of map) if (s.winners === 0) map.delete(id);

    if (map.size > 0) {
      const totals = await this.prisma.fairnessSession.findMany({
        where: { giveawayId: { in: [...map.keys()] } },
        select: { giveawayId: true, totalTickets: true },
      });
      for (const t of totals) {
        const s = map.get(t.giveawayId);
        if (s) s.totalTickets = Math.max(s.totalTickets, t.totalTickets);
      }
    }
    return map;
  }

  /**
   * Калибровка: сколько побед у зрителей на самом деле и сколько полагалось по их шансам.
   * Если система честная, столбики «факт» и «ожидание» почти совпадают.
   */
  async calibration(channelLogin: string | null, daysRaw = 30): Promise<ChannelCalibration> {
    const days = Math.min(90, Math.max(7, Math.floor(daysRaw) || 30));
    const login = (channelLogin || '').trim().toLowerCase().replace(/^@/, '') || null;
    const cacheKey = `fair:calib:${login ?? '*'}:${days}`;
    const cached = await this.redis.get(cacheKey).catch(() => null);
    if (cached) return JSON.parse(cached) as ChannelCalibration;

    let channelId: string | null = null;
    if (login) {
      const s = await this.prisma.fairnessSession.findFirst({
        where: { channelLogin: login },
        orderBy: { createdAt: 'desc' },
        select: { channelId: true },
      });
      channelId = s?.channelId ?? '__none__';
    }

    const since = new Date(Date.now() - days * DAY);
    const sessions = await this.loadSessions(channelId, since);
    const ids = [...sessions.keys()];

    const viewers = new Map<
      string,
      {
        username: string;
        participations: number;
        wins: number;
        expected: number;
        chances: number[];
      }
    >();
    let balancedSessions = 0;
    if (ids.length > 0) {
      const meta = await this.prisma.fairnessSession.findMany({
        where: { giveawayId: { in: ids } },
        select: { luckBalance: true },
      });
      balancedSessions = meta.filter((m) => parseLuckConfig(m.luckBalance) !== null).length;

      for (let i = 0; i < ids.length; i += 200) {
        const rows = await this.prisma.fairnessEntry.findMany({
          where: { giveawayId: { in: ids.slice(i, i + 200) }, isEligible: true },
          select: { giveawayId: true, twitchUserId: true, twitchUsername: true, entryWeight: true },
        });
        for (const row of rows) {
          const s = sessions.get(row.giveawayId);
          if (!s || s.skip.has(row.twitchUserId)) continue;
          const v = viewers.get(row.twitchUserId) ?? {
            username: row.twitchUsername,
            participations: 0,
            wins: 0,
            expected: 0,
            chances: [],
          };
          const c = chancePpm(s.winners, row.entryWeight, s.totalTickets) / 1_000_000;
          v.participations += 1;
          v.expected += c;
          v.chances.push(c);
          if (s.won.has(row.twitchUserId)) v.wins += 1;
          viewers.set(row.twitchUserId, v);
        }
      }
    }

    const histogram = [0, 1, 2, 3, 4].map((k) => ({ k, actual: 0, expected: 0 }));
    const all: CalibrationViewer[] = [];
    let wins = 0;
    let expectedWins = 0;
    for (const [id, v] of viewers) {
      wins += v.wins;
      expectedWins += v.expected;
      histogram[Math.min(4, v.wins)].actual += 1;
      // Точное распределение побед зрителя по его шансам в каждом розыгрыше
      const dist = winsDistribution(v.chances, 4);
      for (let k = 0; k <= 4; k++) histogram[k].expected += dist[k];
      all.push({
        twitchUserId: id,
        username: v.username,
        participations: v.participations,
        wins: v.wins,
        expected: v.expected,
        pValue: v.wins >= 1 ? winsTail(v.chances, v.wins) : 1,
        anomaly: false,
      });
    }

    // Поправка на множественность: из 1000 зрителей кто-то «редкий» найдётся и при честном рандоме
    const n = Math.max(1, all.length);
    for (const v of all) v.anomaly = v.wins >= 2 && v.pValue * n < 0.01;
    const worst = all.reduce((m, v) => Math.min(m, v.pValue), 1);

    const result: ChannelCalibration = {
      channel: login,
      days,
      sessions: ids.length,
      balancedSessions,
      viewers: all.length,
      wins,
      expectedWins: Number(expectedWins.toFixed(3)),
      histogram: histogram.map((h) => ({ ...h, expected: Number(h.expected.toFixed(2)) })),
      topWinners: all
        .filter((v) => v.wins > 0)
        .sort((a, b) => b.wins - a.wins || a.pValue - b.pValue)
        .slice(0, 12)
        .map((v) => ({ ...v, expected: Number(v.expected.toFixed(3)) })),
      anomalies: all.filter((v) => v.anomaly).length,
      worstPValue: Math.min(1, worst * n),
      generatedAt: new Date().toISOString(),
    };
    await this.redis.set(cacheKey, JSON.stringify(result), 600).catch(() => undefined);
    return result;
  }

  /** Для радара: ожидаемое число побед зрителей на канале за 30 дней */
  async expectedWinsOnChannel(
    channelId: string,
    twitchUserIds: string[],
    excludeGiveawayId?: string,
  ): Promise<Map<string, { wins: number; expected: number; pValue: number }>> {
    const out = new Map<
      string,
      { wins: number; expected: number; pValue: number; chances: number[] }
    >();
    if (!channelId || twitchUserIds.length === 0) return out;
    const sessions = await this.loadSessions(
      channelId,
      new Date(Date.now() - 30 * DAY),
      excludeGiveawayId,
    );
    if (sessions.size === 0) return out;
    const ids = [...sessions.keys()];
    for (let i = 0; i < twitchUserIds.length; i += ID_CHUNK) {
      const rows = await this.prisma.fairnessEntry.findMany({
        where: {
          giveawayId: { in: ids },
          twitchUserId: { in: twitchUserIds.slice(i, i + ID_CHUNK) },
          isEligible: true,
        },
        select: { giveawayId: true, twitchUserId: true, entryWeight: true },
      });
      for (const row of rows) {
        const s = sessions.get(row.giveawayId);
        if (!s || s.skip.has(row.twitchUserId)) continue;
        const v = out.get(row.twitchUserId) ?? { wins: 0, expected: 0, pValue: 1, chances: [] };
        const c = chancePpm(s.winners, row.entryWeight, s.totalTickets) / 1_000_000;
        v.expected += c;
        v.chances.push(c);
        if (s.won.has(row.twitchUserId)) v.wins += 1;
        out.set(row.twitchUserId, v);
      }
    }
    for (const v of out.values()) v.pValue = v.wins > 0 ? winsTail(v.chances, v.wins) : 1;
    return out;
  }
}
