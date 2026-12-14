import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { parseSteamTradeUrl } from '../common/steam-trade-url.js';
import { StreamerBlockedUsersService } from '../streamer-blocked-users/streamer-blocked-users.service.js';
import { LuckBalanceService } from '../fairness/luck-balance.service.js';

/**
 * Радар твинков: перед розыгрышем показывает стримеру подозрительных участников и связи между ними.
 *
 * Признаки (каждый даёт очки риска, итог 0–100):
 *  - свежий Twitch-аккаунт;
 *  - общий IP с другими участниками (только раздачи; IP хранится хешем);
 *  - один Steam на нескольких Twitch и наоборот — по всей истории сайта;
 *  - Steam-аккаунты, созданные «пачкой» (соседние номера аккаунтов);
 *  - одинаковый логин на сайте; похожие ники (vasya228 / v4sya_1337);
 *  - волна свежих аккаунтов за 10 секунд; ноль активности на канале; частые победы на других каналах.
 * Экран стрима безопасен: IP не показывается вовсе, Steam — маской «···1234», логин — первыми буквами.
 */

export type RadarRow = {
  uid: string;
  username: string;
  avatar: string | null;
  joinedAt: number;
  ipHash?: string | null;
  steamPartner?: string | null;
  siteLogin?: string | null;
};

type Level = 'high' | 'medium' | 'low';
type GroupKind = 'ip' | 'steam' | 'twitch_steam' | 'steam_batch' | 'site' | 'nick' | 'wave';
export type RadarFlag = { code: string; text: string; points: number };
export type RadarGroup = {
  id: string;
  kind: GroupKind;
  title: string;
  hint: string;
  level: Level;
  members: string[];
};
export type RadarMember = {
  uid: string;
  username: string;
  avatar: string | null;
  joinedAt: number;
  risk: number;
  level: Level | 'clean';
  flags: RadarFlag[];
  groups: string[];
  ageDays: number | null;
  steam: string | null;
  site: string | null;
  watchMinutes: number;
  messages: number;
  wins30: number;
  winner: boolean;
};

const DAY = 86_400_000;
const WAVE_SEC = 10;
/** Соседние номера Steam-аккаунтов: созданы почти одновременно */
const STEAM_BATCH_GAP = 300;
const HELIX_LOOKUP_MAX = 3000;
const MEMBERS_MAX = 600;
const CACHE_MS = 4000;

const LEET: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '@': 'a',
  $: 's',
  '!': 'i',
};

/** «Скелет» ника: v4sya_1337 → vasya, VASYAAA228 → vasya. Цифры на конце и разделители не важны */
export function nickSkeleton(name: string): string {
  const lower = name.toLowerCase().replace(/[0-9_\-.]+$/, '');
  let out = '';
  for (const ch of lower) {
    const c = LEET[ch] ?? ch;
    if (!/[a-zа-яё]/.test(c)) continue;
    if (out.endsWith(c)) continue;
    out += c;
  }
  return out;
}

function maskSite(v: string | null | undefined): string | null {
  if (!v) return null;
  return v.length <= 2 ? '••' : `${v.slice(0, 2)}${'•'.repeat(Math.min(6, v.length - 2))}`;
}

const steamMask = (p: string | null | undefined) => (p ? `Steam ···${p.slice(-4)}` : null);
const levelOf = (risk: number): Level | 'clean' =>
  risk >= 50 ? 'high' : risk >= 25 ? 'medium' : risk > 0 ? 'low' : 'clean';

@Injectable()
export class RadarService {
  private readonly logger = new Logger(RadarService.name);
  private readonly cache = new Map<string, { at: number; value: unknown }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly twitch: TwitchService,
    private readonly config: ConfigService,
    private readonly blocked: StreamerBlockedUsersService,
    @Optional() private readonly luck?: LuckBalanceService,
  ) {}

  /* ---------- Розыгрыши стримера ---------- */

  async giveawayReport(streamerId: string, giveawayId: string) {
    const g = await this.prisma.giveaway.findFirst({
      where: { id: giveawayId, streamerId },
      select: { id: true, status: true },
    });
    if (!g) throw new NotFoundException('Розыгрыш не найден');
    return this.cached(`g:${streamerId}:${giveawayId}`, () =>
      this.giveawayAnalyze(streamerId, giveawayId, g.status === 'ACTIVE'),
    );
  }

  private async giveawayAnalyze(streamerId: string, giveawayId: string, canExclude: boolean) {
    const [participants, excluded, winners] = await Promise.all([
      this.prisma.participant.findMany({
        where: { giveawayId },
        select: {
          twitchUserId: true,
          twitchUsername: true,
          entryTimestamp: true,
          isEligible: true,
          rejectionReason: true,
        },
        take: 50_000,
      }),
      this.redis.getClient().smembers(this.giveawayExcludedKey(giveawayId)),
      this.prisma.winner.findMany({ where: { giveawayId }, select: { twitchUserId: true } }),
    ]);
    const gone = new Set(excluded);
    const users = await this.prisma.user.findMany({
      where: { twitchUserId: { in: participants.map((p) => p.twitchUserId) } },
      select: { twitchUserId: true, twitchAvatar: true, steamTradeUrl: true },
    });
    const byUid = new Map(users.map((u) => [u.twitchUserId, u]));
    const rows: RadarRow[] = participants
      .filter((p) => !gone.has(p.twitchUserId))
      .map((p) => ({
        uid: p.twitchUserId,
        username: p.twitchUsername,
        avatar: byUid.get(p.twitchUserId)?.twitchAvatar ?? null,
        joinedAt: p.entryTimestamp.getTime(),
        steamPartner: parseSteamTradeUrl(byUid.get(p.twitchUserId)?.steamTradeUrl)?.partner ?? null,
      }));
    return this.analyze(streamerId, giveawayId, rows, {
      canExclude,
      winners: winners.map((w) => w.twitchUserId),
      excluded: gone.size,
      hasIp: false,
    });
  }

  /** Исключить из розыгрыша стримера: участие недействительно, при выборе победителя их пропускаем */
  async excludeFromGiveaway(
    streamerId: string,
    giveawayId: string,
    uids: string[],
    block: boolean,
  ) {
    const g = await this.prisma.giveaway.findFirst({
      where: { id: giveawayId, streamerId },
      select: { id: true, status: true },
    });
    if (!g) throw new NotFoundException('Розыгрыш не найден');
    if (g.status !== 'ACTIVE') throw new BadRequestException('Исключать можно, пока розыгрыш идёт');
    const list = cleanIds(uids);
    if (list.length === 0) return { excluded: 0 };
    const rows = await this.prisma.participant.findMany({
      where: { giveawayId, twitchUserId: { in: list } },
      select: { twitchUserId: true, twitchUsername: true, isEligible: true },
    });
    await this.prisma.participant.updateMany({
      where: { giveawayId, twitchUserId: { in: list } },
      data: { isEligible: false, rejectionReason: 'Исключён стримером (радар)' },
    });
    const client = this.redis.getClient();
    await client
      .multi()
      .sadd(this.giveawayExcludedKey(giveawayId), ...list)
      .expire(this.giveawayExcludedKey(giveawayId), 30 * 24 * 3600)
      .exec();
    const removed = await client
      .srem(`giveaway:participants:${giveawayId}`, ...list)
      .catch(() => 0);
    if (removed > 0)
      await client.decrby(`giveaway:count:eligible:${giveawayId}`, removed).catch(() => undefined);
    if (block)
      await this.blockAll(
        streamerId,
        rows.map((r) => [r.twitchUserId, r.twitchUsername] as const),
      );
    this.cache.delete(`g:${streamerId}:${giveawayId}`);
    return { excluded: rows.length };
  }

  giveawayExcludedKey(giveawayId: string) {
    return `radar:x:${giveawayId}`;
  }

  async blockAll(streamerId: string, list: ReadonlyArray<readonly [string, string]>) {
    for (const [uid, name] of list) {
      await this.blocked
        .block(streamerId, uid, name, 'Радар: подозрение на твинка')
        .catch(() => undefined);
    }
  }

  dropCache(key: string) {
    this.cache.delete(key);
  }

  async cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as T;
    const value = await fn();
    this.cache.set(key, { at: Date.now(), value });
    if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value as string);
    return value;
  }

  /* ---------- Анализ ---------- */

  async analyze(
    streamerId: string,
    poolId: string,
    rows: RadarRow[],
    opts: { canExclude: boolean; winners: string[]; excluded: number; hasIp: boolean },
  ) {
    const uids = rows.map((r) => r.uid);
    const now = Date.now();
    const [ages, channel, wins, links, levels, luck, network] = await Promise.all([
      this.accountAges(uids),
      this.channelFacts(streamerId, uids),
      this.recentWins(uids, poolId),
      this.steamLinks(
        uids,
        rows.map((r) => r.steamPartner).filter((p): p is string => !!p),
      ),
      this.cachedSteamLevels(rows.map((r) => r.steamPartner).filter((p): p is string => !!p)),
      this.channelLuck(streamerId, uids, poolId),
      this.networkBlocks(streamerId, uids),
    ]);

    const flags = new Map<string, RadarFlag[]>(uids.map((u) => [u, []]));
    const memberGroups = new Map<string, string[]>(uids.map((u) => [u, []]));
    const groups: RadarGroup[] = [];
    const byUid = new Map(rows.map((r) => [r.uid, r]));
    const nameOf = (uid: string) => byUid.get(uid)?.username ?? links.names.get(uid) ?? uid;
    const add = (uid: string, f: RadarFlag) => {
      const list = flags.get(uid);
      if (list && !list.some((x) => x.code === f.code)) list.push(f);
    };
    const addGroup = (g: RadarGroup) => {
      groups.push(g);
      for (const m of g.members) memberGroups.get(m)?.push(g.id);
    };
    const ageDays = (uid: string) => {
      const at = ages.get(uid);
      return at ? Math.floor((now - at) / DAY) : null;
    };

    // Свежие аккаунты
    for (const r of rows) {
      const d = ageDays(r.uid);
      if (d === null) continue;
      if (d < 7) add(r.uid, { code: 'fresh', text: `Аккаунту Twitch ${d} дн.`, points: 40 });
      else if (d < 30) add(r.uid, { code: 'fresh', text: `Аккаунту Twitch ${d} дн.`, points: 20 });
      else if (d < 90) add(r.uid, { code: 'young', text: `Аккаунту Twitch ${d} дн.`, points: 5 });
    }

    // Общий IP
    if (opts.hasIp) {
      const byIp = groupBy(
        rows.filter((r) => r.ipHash),
        (r) => r.ipHash as string,
      );
      let n = 0;
      for (const list of byIp.values()) {
        if (list.length < 2) continue;
        n++;
        const members = list.map((r) => r.uid);
        for (const m of members)
          add(m, { code: 'ip', text: `Одно подключение ещё с ${members.length - 1}`, points: 35 });
        addGroup({
          id: `ip${n}`,
          kind: 'ip',
          title: `Одно подключение · ${members.length} акк.`,
          hint: 'Вошли с одного IP. Бывает у семьи или в общежитии, но чаще — твинки одного человека.',
          level: members.length >= 3 ? 'high' : 'medium',
          members,
        });
      }
    }

    // Один Steam — несколько Twitch (по всей истории сайта)
    let sn = 0;
    const seenSteam = new Set<string>();
    for (const r of rows) {
      const p = r.steamPartner;
      if (!p || seenSteam.has(p)) continue;
      seenSteam.add(p);
      const owners = links.byPartner.get(p);
      if (!owners || owners.size < 2) continue;
      sn++;
      const inPool = [...owners].filter((u) => byUid.has(u));
      const outside = [...owners].filter((u) => !byUid.has(u)).map(nameOf);
      for (const m of inPool) {
        add(m, {
          code: 'steam_shared',
          text: `${steamMask(p)} привязан ещё к ${owners.size - 1} Twitch${outside.length ? `: ${outside.slice(0, 3).join(', ')}` : ''}`,
          points: 50,
        });
      }
      addGroup({
        id: `st${sn}`,
        kind: 'steam',
        title: `${steamMask(p)} · ${owners.size} Twitch`,
        hint: outside.length
          ? `Один Steam-аккаунт у нескольких Twitch. Вне этого розыгрыша: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? '…' : ''}`
          : 'Один Steam-аккаунт у нескольких Twitch-аккаунтов.',
        level: 'high',
        members: inPool,
      });
    }

    // Один Twitch — несколько Steam
    for (const r of rows) {
      const ps = links.byUser.get(r.uid);
      if (ps && ps.size >= 2) {
        add(r.uid, {
          code: 'steam_many',
          text: `Использовал ${ps.size} разных Steam-аккаунта`,
          points: ps.size >= 3 ? 30 : 20,
        });
      }
    }
    const manySteam = rows
      .filter((r) => (links.byUser.get(r.uid)?.size ?? 0) >= 2)
      .map((r) => r.uid);
    if (manySteam.length > 0) {
      addGroup({
        id: 'tws',
        kind: 'twitch_steam',
        title: `Меняли Steam · ${manySteam.length}`,
        hint: 'Один Twitch-аккаунт заходил с разными Steam — так собирают призы на несколько аккаунтов.',
        level: 'medium',
        members: manySteam,
      });
    }

    // Steam-аккаунты «пачкой»: номера идут подряд
    const withSteam = rows
      .filter((r) => r.steamPartner && /^\d+$/.test(r.steamPartner))
      .sort((a, b) => Number(a.steamPartner) - Number(b.steamPartner));
    let batch: RadarRow[] = [];
    let bn = 0;
    const flushBatch = () => {
      const distinct = new Set(batch.map((r) => r.steamPartner));
      if (distinct.size >= 2) {
        bn++;
        const members = batch.map((r) => r.uid);
        for (const m of members)
          add(m, {
            code: 'steam_batch',
            text: `Steam создан рядом с ${members.length - 1} другими`,
            points: 20,
          });
        addGroup({
          id: `sb${bn}`,
          kind: 'steam_batch',
          title: `Steam-аккаунты подряд · ${members.length}`,
          hint: 'Номера Steam-аккаунтов почти соседние — их создали почти одновременно.',
          level: members.length >= 3 ? 'high' : 'medium',
          members,
        });
      }
      batch = [];
    };
    for (const r of withSteam) {
      const last = batch[batch.length - 1];
      if (last && Number(r.steamPartner) - Number(last.steamPartner) > STEAM_BATCH_GAP)
        flushBatch();
      batch.push(r);
    }
    flushBatch();

    // Низкий уровень Steam (только если уже знаем его из кэша)
    for (const r of rows) {
      const lvl = r.steamPartner ? levels.get(r.steamPartner) : undefined;
      if (lvl === 0) add(r.uid, { code: 'steam_lvl', text: 'Steam уровень 0', points: 10 });
      else if (lvl === null)
        add(r.uid, { code: 'steam_private', text: 'Steam-профиль скрыт', points: 5 });
    }

    // Одинаковый логин на сайте
    const bySite = groupBy(
      rows.filter((r) => r.siteLogin),
      (r) => (r.siteLogin as string).trim().toLowerCase(),
    );
    let ln = 0;
    for (const [login, list] of bySite) {
      if (list.length < 2) continue;
      ln++;
      const members = list.map((r) => r.uid);
      for (const m of members)
        add(m, {
          code: 'site',
          text: `Тот же логин на сайте у ${members.length - 1} других`,
          points: 50,
        });
      addGroup({
        id: `si${ln}`,
        kind: 'site',
        title: `Логин ${maskSite(login)} · ${members.length} Twitch`,
        hint: 'Несколько Twitch-аккаунтов указали один и тот же логин на сайте — приз уйдёт одному человеку.',
        level: 'high',
        members,
      });
    }

    // Похожие ники
    const byNick = groupBy(rows, (r) => nickSkeleton(r.username));
    let nn = 0;
    for (const [sk, list] of byNick) {
      if (sk.length < 4 || list.length < 2) continue;
      nn++;
      const members = list.map((r) => r.uid);
      const freshCount = members.filter((m) => (ageDays(m) ?? 999) < 30).length;
      for (const m of members)
        add(m, {
          code: 'nick',
          text: `Похожий ник у ${members.length - 1} других`,
          points: freshCount >= 2 ? 25 : 15,
        });
      addGroup({
        id: `nk${nn}`,
        kind: 'nick',
        title: `Похожие ники «${sk}» · ${members.length}`,
        hint:
          freshCount >= 2
            ? `Похожие ники, из них свежих аккаунтов: ${freshCount}.`
            : 'Ники отличаются цифрами, буквами-заменами или повтором букв.',
        level: freshCount >= 2 || members.length >= 4 ? 'high' : 'medium',
        members,
      });
    }

    // Волна свежих аккаунтов: 3+ аккаунта младше 30 дней за 10 секунд
    const freshRows = rows
      .filter((r) => (ageDays(r.uid) ?? 999) < 30)
      .sort((a, b) => a.joinedAt - b.joinedAt);
    let wn = 0;
    for (let i = 0; i < freshRows.length; ) {
      let j = i;
      while (
        j + 1 < freshRows.length &&
        freshRows[j + 1].joinedAt - freshRows[i].joinedAt <= WAVE_SEC * 1000
      )
        j++;
      const wave = freshRows.slice(i, j + 1);
      if (wave.length >= 3) {
        wn++;
        const members = wave.map((r) => r.uid);
        for (const m of members)
          add(m, {
            code: 'wave',
            text: `Вошёл в волне из ${members.length} свежих аккаунтов`,
            points: 20,
          });
        addGroup({
          id: `wv${wn}`,
          kind: 'wave',
          title: `Волна свежих аккаунтов · ${members.length}`,
          hint: `${members.length} аккаунтов младше 30 дней вошли за ${Math.max(1, Math.round((wave[wave.length - 1].joinedAt - wave[0].joinedAt) / 1000))} с.`,
          level: 'high',
          members,
        });
        i = j + 1;
      } else i++;
    }

    // Ни минуты на канале и ни одного сообщения
    for (const r of rows) {
      const c = channel.get(r.uid);
      if (!c || (c.watchMinutes === 0 && c.messages === 0))
        add(r.uid, {
          code: 'no_activity',
          text: 'Ни минуты на канале и ни одного сообщения',
          points: 10,
        });
    }

    // Частые победы на сайте за 30 дней
    for (const r of rows) {
      const w = wins.get(r.uid);
      if (!w || w.wins < 2) continue;
      add(r.uid, {
        code: 'wins',
        text: `Выиграл ${w.wins} раз за 30 дн.${w.channels > 1 ? ` на ${w.channels} каналах` : ''}`,
        points: w.wins >= 5 ? 30 : 15,
      });
    }

    // Общий чёрный список: этого зрителя уже заблокировали другие каналы сети
    for (const r of rows) {
      const n = network.get(r.uid);
      if (!n) continue;
      add(r.uid, {
        code: 'network',
        text: `В общем чёрном списке у ${n} ${n === 1 ? 'канала' : 'каналов'}`,
        points: n >= 3 ? 40 : n === 2 ? 30 : 15,
      });
    }

    // Везёт сильнее, чем позволяют шансы: победы на этом канале против ожидаемых по билетам
    for (const r of rows) {
      const l = luck.get(r.uid);
      if (!l || l.wins < 2 || l.pValue >= 0.01) continue;
      const odds = l.pValue > 0 ? Math.round(1 / l.pValue) : 0;
      add(r.uid, {
        code: 'lucky',
        text: `Побед на канале: ${l.wins} за 30 дн., по шансам ожидалось ${l.expected.toFixed(2)}${odds ? ` — случайно так бывает 1 раз из ${odds.toLocaleString('ru-RU')}` : ''}`,
        points: l.pValue < 0.001 ? 25 : 15,
      });
    }

    // Аватар по умолчанию
    for (const r of rows) {
      if (!r.avatar || /user-default-pictures/i.test(r.avatar))
        add(r.uid, { code: 'avatar', text: 'Стандартная аватарка', points: 5 });
    }

    const winnersSet = new Set(opts.winners);
    const members: RadarMember[] = rows.map((r) => {
      const f = (flags.get(r.uid) ?? []).sort((a, b) => b.points - a.points);
      const risk = Math.min(
        100,
        f.reduce((s, x) => s + x.points, 0),
      );
      const c = channel.get(r.uid);
      return {
        uid: r.uid,
        username: r.username,
        avatar: r.avatar,
        joinedAt: r.joinedAt,
        risk,
        level: levelOf(risk),
        flags: f,
        groups: memberGroups.get(r.uid) ?? [],
        ageDays: ageDays(r.uid),
        steam: steamMask(r.steamPartner),
        site: maskSite(r.siteLogin),
        watchMinutes: c?.watchMinutes ?? 0,
        messages: c?.messages ?? 0,
        wins30: wins.get(r.uid)?.wins ?? 0,
        winner: winnersSet.has(r.uid),
      };
    });
    members.sort(
      (a, b) => Number(b.winner) - Number(a.winner) || b.risk - a.risk || a.joinedAt - b.joinedAt,
    );

    const order: Record<Level, number> = { high: 0, medium: 1, low: 2 };
    groups.sort((a, b) => order[a.level] - order[b.level] || b.members.length - a.members.length);

    const count = (code: string) =>
      members.filter((m) => m.flags.some((f) => f.code === code)).length;
    return {
      generatedAt: now,
      total: rows.length,
      excluded: opts.excluded,
      canExclude: opts.canExclude,
      hasIp: opts.hasIp,
      summary: {
        high: members.filter((m) => m.level === 'high').length,
        medium: members.filter((m) => m.level === 'medium').length,
        fresh7: rows.filter((r) => (ageDays(r.uid) ?? 999) < 7).length,
        fresh30: rows.filter((r) => (ageDays(r.uid) ?? 999) < 30).length,
        ageUnknown: rows.filter((r) => ageDays(r.uid) === null).length,
        sameIp: count('ip'),
        steamShared: count('steam_shared'),
        steamMany: count('steam_many'),
        steamBatch: count('steam_batch'),
        sameSite: count('site'),
        similarNick: count('nick'),
        wave: count('wave'),
        noActivity: count('no_activity'),
        frequentWinners: count('wins'),
        luckyWinners: count('lucky'),
        peakPer10s: peakPer(rows, WAVE_SEC),
      },
      groups: groups.slice(0, 200),
      members: members.filter((m) => m.risk > 0 || m.winner).slice(0, MEMBERS_MAX),
      clean: members.filter((m) => m.risk === 0).length,
    };
  }

  /* ---------- Данные ---------- */

  /** Дата создания Twitch-аккаунта: база → кэш → Helix (пачками по 100) */
  private async accountAges(uids: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const part of chunks(uids, 5000)) {
      const users = await this.prisma.user.findMany({
        where: { twitchUserId: { in: part }, twitchCreatedAt: { not: null } },
        select: { twitchUserId: true, twitchCreatedAt: true },
      });
      for (const u of users)
        if (u.twitchCreatedAt) out.set(u.twitchUserId, u.twitchCreatedAt.getTime());
    }
    let missing = uids.filter((u) => !out.has(u));
    if (missing.length === 0) return out;
    const client = this.redis.getClient();
    for (const part of chunks(missing, 1000)) {
      const vals = await client.mget(...part.map((u) => `tw:created:${u}`));
      part.forEach((u, i) => {
        const v = Number(vals[i]);
        if (Number.isFinite(v) && v > 0) out.set(u, v);
      });
    }
    missing = uids.filter((u) => !out.has(u) && /^\d+$/.test(u)).slice(0, HELIX_LOOKUP_MAX);
    if (missing.length === 0) return out;
    const token = await this.twitch.getAppAccessToken();
    const clientId = this.config.get<string>('TWITCH_CLIENT_ID') ?? '';
    if (!token || !clientId) return out;
    const fetched: Array<[string, number]> = [];
    for (const part of chunks(missing, 100)) {
      const url = new URL('https://api.twitch.tv/helix/users');
      for (const id of part) url.searchParams.append('id', id);
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, 'Client-Id': clientId },
      }).catch(() => null);
      if (!res?.ok) break;
      const body = (await res.json()) as { data?: Array<{ id: string; created_at: string }> };
      for (const u of body.data ?? []) {
        const t = Date.parse(u.created_at);
        if (Number.isFinite(t)) fetched.push([u.id, t]);
      }
    }
    if (fetched.length) {
      const m = client.multi();
      for (const [id, t] of fetched) {
        out.set(id, t);
        m.set(`tw:created:${id}`, String(t), 'EX', 30 * 24 * 3600);
      }
      await m.exec();
      // Зрителям, которые уже есть в базе, запоминаем навсегда
      await this.prisma.$executeRaw`
          UPDATE "User" u SET "twitchCreatedAt" = to_timestamp(v.t / 1000.0)
          FROM unnest(${fetched.map((f) => f[0])}::text[], ${fetched.map((f) => f[1])}::bigint[]) AS v(id, t)
          WHERE u."twitchUserId" = v.id AND u."twitchCreatedAt" IS NULL`.catch((err) =>
        this.logger.warn(
          `radar: twitchCreatedAt ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
    return out;
  }

  private async channelFacts(streamerId: string, uids: string[]) {
    const out = new Map<string, { watchMinutes: number; messages: number }>();
    for (const part of chunks(uids, 5000)) {
      const rows = await this.prisma.channelViewer.findMany({
        where: { streamerId, twitchUserId: { in: part } },
        select: { twitchUserId: true, watchtimeMinutes: true, messagesCount: true },
      });
      for (const r of rows)
        out.set(r.twitchUserId, { watchMinutes: r.watchtimeMinutes, messages: r.messagesCount });
    }
    return out;
  }

  /** Сколько каналов сети заблокировали зрителей — только для участников обмена */
  private async networkBlocks(streamerId: string, uids: string[]) {
    const cfg = await this.blocked
      .networkConfig(streamerId)
      .catch(() => ({ share: false, min: 0 }));
    if (!cfg.share) return new Map<string, number>();
    return this.blocked.networkCounts(uids).catch(() => new Map<string, number>());
  }

  /** Победы на канале против ожидания по шансам — из баланса удачи */
  private async channelLuck(streamerId: string, uids: string[], poolId: string) {
    if (!this.luck) return new Map<string, { wins: number; expected: number; pValue: number }>();
    const streamer = await this.prisma.streamer.findUnique({
      where: { id: streamerId },
      select: { twitchChannelId: true },
    });
    if (!streamer?.twitchChannelId)
      return new Map<string, { wins: number; expected: number; pValue: number }>();
    return this.luck
      .expectedWinsOnChannel(streamer.twitchChannelId, uids, poolId)
      .catch(() => new Map<string, { wins: number; expected: number; pValue: number }>());
  }

  /** Победы за 30 дней на всём сайте (кроме этого розыгрыша) */
  private async recentWins(uids: string[], poolId: string) {
    const out = new Map<string, { wins: number; channels: number }>();
    if (uids.length === 0) return out;
    const since = new Date(Date.now() - 30 * DAY);
    const rows = await this.prisma.$queryRaw<
      Array<{ uid: string; wins: number; channels: number }>
    >`
      SELECT r."winnerTwitchUserId" AS uid, COUNT(*)::int AS wins, COUNT(DISTINCT s."channelLogin")::int AS channels
      FROM "FairnessRoll" r JOIN "FairnessSession" s ON s."giveawayId" = r."giveawayId"
      WHERE r.outcome = 'WON' AND r."drawnAt" >= ${since} AND r."giveawayId" <> ${poolId}
        AND r."winnerTwitchUserId" = ANY(${uids}::text[])
      GROUP BY 1`;
    for (const r of rows) out.set(r.uid, { wins: r.wins, channels: r.channels });
    return out;
  }

  /**
   * Связи Steam ↔ Twitch по всей истории: профили зрителей и все входы в раздачи.
   * byPartner — какие Twitch пользовались Steam; byUser — какие Steam были у Twitch.
   */
  private async steamLinks(uids: string[], partners: string[]) {
    const byPartner = new Map<string, Set<string>>();
    const byUser = new Map<string, Set<string>>();
    const names = new Map<string, string>();
    if (uids.length === 0) return { byPartner, byUser, names };
    const ps = [...new Set(partners)];
    const pairs = await this.prisma.$queryRaw<
      Array<{ uid: string; name: string; p: string | null }>
    >`
      SELECT "twitchUserId" AS uid, "twitchUsername" AS name, substring("steamTradeUrl" from 'partner=([0-9]+)') AS p
      FROM "User"
      WHERE "steamTradeUrl" IS NOT NULL
        AND ("twitchUserId" = ANY(${uids}::text[]) OR substring("steamTradeUrl" from 'partner=([0-9]+)') = ANY(${ps}::text[]))
      UNION
      SELECT DISTINCT "twitchUserId", username, substring("deliveryValue" from 'partner=([0-9]+)')
      FROM "SkinDropEntry"
      WHERE "deliveryValue" IS NOT NULL
        AND ("twitchUserId" = ANY(${uids}::text[]) OR substring("deliveryValue" from 'partner=([0-9]+)') = ANY(${ps}::text[]))
      LIMIT 100000`;
    for (const { uid, name, p } of pairs) {
      if (!p) continue;
      names.set(uid, name);
      if (!byPartner.has(p)) byPartner.set(p, new Set());
      byPartner.get(p)!.add(uid);
      if (!byUser.has(uid)) byUser.set(uid, new Set());
      byUser.get(uid)!.add(p);
    }
    return { byPartner, byUser, names };
  }

  /** Уровни Steam, которые уже знаем (без новых запросов в Steam) */
  private async cachedSteamLevels(partners: string[]) {
    const out = new Map<string, number | null>();
    const list = [...new Set(partners)];
    for (const part of chunks(list, 1000)) {
      const vals = await this.redis.getClient().mget(...part.map((p) => `steam:lvl:${p}`));
      part.forEach((p, i) => {
        const v = vals[i];
        if (v === null || v === undefined) return;
        out.set(p, v === 'private' ? null : Number(v));
      });
    }
    return out;
  }
}

function groupBy<T>(list: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of list) {
    const k = key(x);
    if (!k) continue;
    const arr = m.get(k);
    if (arr) arr.push(x);
    else m.set(k, [x]);
  }
  return m;
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function peakPer(rows: RadarRow[], sec: number): number {
  const buckets = new Map<number, number>();
  for (const r of rows) {
    const b = Math.floor(r.joinedAt / (sec * 1000));
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
  }
  return Math.max(0, ...buckets.values());
}

export function cleanIds(uids: unknown): string[] {
  if (!Array.isArray(uids)) return [];
  return [
    ...new Set(
      uids.filter((u): u is string => typeof u === 'string' && u.length > 0 && u.length <= 40),
    ),
  ].slice(0, 5000);
}
