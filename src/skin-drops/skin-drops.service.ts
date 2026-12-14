import { StreamerBlockedUsersService } from '../streamer-blocked-users/streamer-blocked-users.service.js';
import { hasEverWonOnChannel } from '../common/channel-wins.js';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { Prisma, SkinDropDelivery, type SkinDrop } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { FairnessService } from '../fairness/fairness.service.js';
import { normalizeLuckMode } from '../fairness/luck-balance.util.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { AirdropCatalogService } from '../airdrop/airdrop-catalog.service.js';
import { maskTradeUrl, parseSteamTradeUrl } from '../common/steam-trade-url.js';
import { SteamLevelService } from './steam-level.service.js';

export const EXTERIORS = ['FN', 'MW', 'FT', 'WW', 'BS'] as const;
const MAX_OPEN_PER_STREAMER = 3;
const KEY_TTL_SEC = 3 * 24 * 3600;
/** Раздача «по кнопке» без нажатия закрывает приём через сутки */
const NO_TIMER_MAX_SEC = 24 * 3600;
const FLUSH_BATCH = 500;
const STATE_CACHE_MS = 1000;

/** Ключи Redis одной раздачи. Пока идёт приём, Redis — источник правды, база догоняет пачками. */
const K = {
  open: (id: string) => `sd:${id}:open`,
  members: (id: string) => `sd:${id}:m`,
  profiles: (id: string) => `sd:${id}:p`,
  ips: (id: string) => `sd:${id}:ip`,
  trades: (id: string) => `sd:${id}:tr`,
  recent: (id: string) => `sd:${id}:r`,
  /** Исключённые стримером (радар): обратно не войдут */
  excluded: (id: string) => `sd:${id}:x`,
  lock: (id: string) => `sd:${id}:lock`,
  pending: 'sd:pending',
};

/**
 * Вход одной атомарной операцией: нет гонок при тысячах входов в секунду.
 * 1 — вошёл, 0 — уже участвует, -1 — лимит аккаунтов с IP, -2 — Steam-аккаунт уже у другого,
 * -3 — приём закрыт, -4 — стример исключил этого зрителя.
 */
const JOIN_LUA = `
if redis.call('EXISTS', KEYS[7]) == 0 then return -3 end
if redis.call('SISMEMBER', KEYS[8], ARGV[1]) == 1 then return -4 end
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then return 0 end
local maxIp = tonumber(ARGV[4])
if maxIp > 0 and ARGV[3] ~= '' then
  local c = tonumber(redis.call('HGET', KEYS[3], ARGV[3]) or '0')
  if c >= maxIp then return -1 end
end
if ARGV[5] ~= '' then
  local owner = redis.call('HGET', KEYS[4], ARGV[5])
  if owner and owner ~= ARGV[1] then return -2 end
end
redis.call('SADD', KEYS[1], ARGV[1])
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
if ARGV[3] ~= '' then redis.call('HINCRBY', KEYS[3], ARGV[3], 1) end
if ARGV[5] ~= '' then redis.call('HSET', KEYS[4], ARGV[5], ARGV[1]) end
redis.call('LPUSH', KEYS[5], ARGV[6])
redis.call('LTRIM', KEYS[5], 0, 39)
redis.call('RPUSH', KEYS[6], ARGV[7])
local ttl = tonumber(ARGV[8])
for i = 1, 5 do redis.call('EXPIRE', KEYS[i], ttl) end
return 1
`;

export interface CreateSkinDropInput {
  skinId: unknown;
  exterior?: unknown;
  statTrak?: unknown;
  price?: unknown;
  copies?: unknown;
  durationMin?: unknown;
  /** Без таймера: раздача идёт, пока стример не нажмёт «Разыграть» */
  noTimer?: unknown;
  autoDraw?: unknown;
  needTrade?: unknown;
  needSiteLogin?: unknown;
  deliverySite?: unknown;
  siteRefUrl?: unknown;
  minAccountAgeDays?: unknown;
  minWatchMinutes?: unknown;
  minSteamLevel?: unknown;
  maxPerIp?: unknown;
  luckMode?: unknown;
  neverWonOnly?: unknown;
  title?: unknown;
}

export interface ViewerIdentity {
  id: string;
  twitchUserId: string;
  twitchUsername: string;
  twitchAvatar: string | null;
}

/** u — ник, a — аватар, t — время входа, d — трейд-ссылка, s — логин на сайте */
/** i — хеш IP (сам адрес не храним), для радара */
type EntryProfile = {
  u: string;
  a: string | null;
  t: number;
  d: string | null;
  s?: string | null;
  i?: string | null;
};

function intIn(v: unknown, min: number, max: number, def: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Логин на сайте на экране: первые 2 символа и длина */
function maskLogin(v: string | null): string | null {
  if (!v) return null;
  return v.length <= 2 ? '••' : `${v.slice(0, 2)}${'•'.repeat(Math.min(8, v.length - 2))}`;
}

/** Реферальная ссылка: только http(s), без пробелов, до 300 символов */
function safeRefUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const raw = v.trim();
  if (!raw || raw.length > 300 || /\s/.test(raw)) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function slug(): string {
  const abc = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  return [...bytes].map((b) => abc[b % abc.length]).join('');
}

/** Хеш IP — сам адрес нигде не хранится */
function ipKey(ip: string): string {
  if (!ip || ip === 'unknown') return '';
  return createHash('sha256').update(`sd:${ip}`).digest('hex').slice(0, 16);
}

@Injectable()
export class SkinDropsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SkinDropsService.name);
  private flushTimer: NodeJS.Timeout | null = null;
  private schedTimer: NodeJS.Timeout | null = null;
  private flushing = false;
  private readonly stateCache = new Map<string, { at: number; value: unknown }>();
  private readonly metaCache = new Map<string, { at: number; drop: SkinDrop }>();
  private liveCache: { at: number; value: unknown } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly fairness: FairnessService,
    private readonly twitch: TwitchService,
    private readonly catalog: AirdropCatalogService,
    private readonly steam: SteamLevelService,
    @Optional() private readonly blockedUsers?: StreamerBlockedUsersService,
  ) {}

  /** Что доступно в настройках раздачи */
  config() {
    return { steamLevelCheck: this.steam.available };
  }

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) return;
    this.flushTimer = setInterval(() => void this.flushPending(), 1000);
    this.schedTimer = setInterval(() => void this.tick(), 2000);
  }

  onModuleDestroy() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.schedTimer) clearInterval(this.schedTimer);
  }

  /* ═══════════════════════ Стример ═══════════════════════ */

  async create(streamerId: string, input: CreateSkinDropInput) {
    const streamer = await this.prisma.streamer.findUnique({
      where: { id: streamerId },
      select: {
        id: true,
        twitchChannelId: true,
        twitchUsername: true,
        twitchChannelName: true,
        twitchAvatar: true,
      },
    });
    if (!streamer) throw new NotFoundException('Стример не найден');

    const open = await this.prisma.skinDrop.count({
      where: { streamerId, status: { in: ['OPEN', 'DRAWING'] } },
    });
    if (open >= MAX_OPEN_PER_STREAMER) {
      throw new BadRequestException(
        `Одновременно можно вести не больше ${MAX_OPEN_PER_STREAMER} раздач`,
      );
    }

    const skin =
      typeof input.skinId === 'string' ? await this.catalog.get(input.skinId) : undefined;
    if (!skin) throw new BadRequestException('Выберите скин из каталога');

    const exterior =
      typeof input.exterior === 'string' &&
      (EXTERIORS as readonly string[]).includes(input.exterior)
        ? input.exterior
        : null;
    // Вход всегда через Twitch; стример выбирает, что ещё указать: трейд-ссылку и/или логин на сайте
    const needTrade = input.needTrade !== false;
    const needSiteLogin = input.needSiteLogin === true;
    const deliverySite =
      typeof input.deliverySite === 'string' ? input.deliverySite.trim().slice(0, 40) : '';
    if (needSiteLogin && !deliverySite)
      throw new BadRequestException('Укажите сайт, логин на котором нужен для входа');
    const siteRefUrl = needSiteLogin ? safeRefUrl(input.siteRefUrl) : null;
    if (needSiteLogin && input.siteRefUrl && !siteRefUrl)
      throw new BadRequestException('Реферальная ссылка должна начинаться с https://');
    // Старое поле оставлено для совместимости — выводится из новых
    const delivery = needTrade
      ? SkinDropDelivery.STEAM_TRADE
      : needSiteLogin
        ? SkinDropDelivery.SITE_LOGIN
        : SkinDropDelivery.TWITCH;
    const noTimer = input.noTimer === true;
    // durationSec = 0 — признак раздачи «по кнопке»; приём всё равно закроется через сутки, если стример забудет
    const durationSec = noTimer ? 0 : intIn(input.durationMin, 1, 240, 10) * 60;
    const openForSec = noTimer ? NO_TIMER_MAX_SEC : durationSec;
    const priceRaw = Number(input.price);
    const price =
      Number.isFinite(priceRaw) && priceRaw > 0
        ? Math.min(100_000_000, Math.round(priceRaw))
        : null;
    const title =
      typeof input.title === 'string' && input.title.trim()
        ? input.title.trim().slice(0, 80)
        : null;
    // Уровень Steam проверяется по трейд-ссылке — только когда она нужна для входа
    const minSteamLevel = needTrade ? intIn(input.minSteamLevel, 0, 500, 0) : 0;
    if (minSteamLevel > 0 && !this.steam.available) {
      throw new BadRequestException(
        'Проверка уровня Steam не настроена на сервере (STEAM_API_KEY)',
      );
    }

    const now = new Date();
    let drop: SkinDrop | null = null;
    for (let i = 0; i < 5 && !drop; i++) {
      try {
        drop = await this.prisma.skinDrop.create({
          data: {
            slug: slug(),
            streamerId,
            title,
            skinId: skin.id,
            skinName: skin.name,
            skinImage: skin.image,
            rarityColor: skin.rarityColor,
            exterior,
            statTrak: input.statTrak === true,
            price,
            copies: intIn(input.copies, 1, 20, 1),
            durationSec,
            startedAt: now,
            endsAt: new Date(now.getTime() + openForSec * 1000),
            autoDraw: noTimer ? false : input.autoDraw !== false,
            delivery,
            needTrade,
            needSiteLogin,
            deliverySite: needSiteLogin ? deliverySite : null,
            siteRefUrl,
            minAccountAgeDays: intIn(input.minAccountAgeDays, 0, 3650, 0),
            minWatchMinutes: intIn(input.minWatchMinutes, 0, 100_000, 0),
            minSteamLevel,
            maxPerIp: intIn(input.maxPerIp, 0, 50, 3),
            luckMode: normalizeLuckMode(input.luckMode, 'standard'),
            neverWonOnly: input.neverWonOnly === true,
          },
        });
      } catch (err) {
        if ((err as { code?: string }).code !== 'P2002') throw err;
      }
    }
    if (!drop) throw new Error('Не удалось создать раздачу');

    await this.fairness.createSkinDropSession({
      dropId: drop.id,
      channelId: streamer.twitchChannelId,
      channelLogin: streamer.twitchUsername,
      channelDisplayName: streamer.twitchChannelName || streamer.twitchUsername,
      channelAvatar: streamer.twitchAvatar,
      skinName: skin.name,
      copies: drop.copies,
      startedAt: now,
    });
    await this.redis.getClient().set(K.open(drop.id), '1', 'EX', openForSec + KEY_TTL_SEC);
    return this.streamerView(drop);
  }

  async listForStreamer(streamerId: string) {
    const rows = await this.prisma.skinDrop.findMany({
      where: { streamerId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { winners: { where: { status: 'WON' }, orderBy: { copyIndex: 'asc' }, take: 3 } },
    });
    const live = await Promise.all(
      rows.map((d) =>
        d.status === 'OPEN' ? this.liveCount(d.id) : Promise.resolve(d.entriesCount),
      ),
    );
    return rows.map((d, i) => ({
      ...this.streamerView(d),
      entriesCount: live[i],
      winners: d.winners.map((w) => ({
        username: w.username,
        avatar: w.avatar,
        copyIndex: w.copyIndex,
      })),
    }));
  }

  async detailForStreamer(streamerId: string, id: string) {
    const drop = await this.ownDrop(streamerId, id);
    const [count, winners, recent] = await Promise.all([
      drop.status === 'OPEN' ? this.liveCount(drop.id) : Promise.resolve(drop.entriesCount),
      this.prisma.skinDropWinner.findMany({
        where: { dropId: id },
        orderBy: [{ copyIndex: 'asc' }, { drawnAt: 'asc' }],
      }),
      this.prisma.skinDropEntry.findMany({
        where: { dropId: id },
        orderBy: { joinedAt: 'desc' },
        take: 60,
      }),
    ]);
    return {
      ...this.streamerView(drop),
      entriesCount: count,
      // Полная ссылка нужна стримеру для обмена, но на экран идёт только маска
      winners: winners.map((w) => ({
        ...w,
        deliveryMasked: maskTradeUrl(w.deliveryValue),
        siteLoginMasked: maskLogin(w.siteLogin),
      })),
      recent: recent.map((e) => ({
        twitchUserId: e.twitchUserId,
        username: e.username,
        avatar: e.avatar,
        joinedAt: e.joinedAt,
      })),
    };
  }

  /**
   * Участники для радара: пока идёт приём — из Redis (там все, включая ещё не перенесённых),
   * потом — из базы. Трейд-ссылку дальше радара не отдаём: нужен только номер Steam-аккаунта.
   */
  async radarSource(streamerId: string, id: string) {
    const drop = await this.ownDrop(streamerId, id);
    type Row = {
      uid: string;
      username: string;
      avatar: string | null;
      joinedAt: number;
      ipHash: string | null;
      steamPartner: string | null;
      siteLogin: string | null;
    };
    let rows: Row[] = [];
    const profiles =
      drop.status === 'OPEN' ? await this.redis.getClient().hgetall(K.profiles(id)) : {};
    if (Object.keys(profiles).length > 0) {
      for (const [uid, raw] of Object.entries(profiles)) {
        try {
          const p = JSON.parse(raw) as EntryProfile;
          rows.push({
            uid,
            username: p.u,
            avatar: p.a,
            joinedAt: p.t,
            ipHash: p.i ?? null,
            steamPartner: parseSteamTradeUrl(p.d)?.partner ?? null,
            siteLogin: p.s ?? null,
          });
        } catch {
          /* битую запись пропускаем */
        }
      }
    } else {
      const entries = await this.prisma.skinDropEntry.findMany({ where: { dropId: id } });
      rows = entries.map((e) => ({
        uid: e.twitchUserId,
        username: e.username,
        avatar: e.avatar,
        joinedAt: e.joinedAt.getTime(),
        ipHash: e.ipHash,
        steamPartner: parseSteamTradeUrl(e.deliveryValue)?.partner ?? null,
        siteLogin: e.siteLogin,
      }));
    }
    const [winners, excludedCount] = await Promise.all([
      this.prisma.skinDropWinner.findMany({
        where: { dropId: id, status: 'WON' },
        select: { twitchUserId: true },
      }),
      this.redis.getClient().scard(K.excluded(id)),
    ]);
    return {
      drop: {
        id: drop.id,
        streamerId: drop.streamerId,
        status: drop.status,
        canExclude: drop.status === 'OPEN',
      },
      excludedCount,
      rows,
      winners: winners.map((w) => w.twitchUserId),
    };
  }

  /** Исключить участников, пока идёт приём: из пула, из базы, обратно не войдут */
  async excludeEntries(
    streamerId: string,
    id: string,
    uids: string[],
  ): Promise<{ excluded: number; names: Map<string, string> }> {
    const drop = await this.ownDrop(streamerId, id);
    if (drop.status !== 'OPEN')
      throw new BadRequestException('Исключать можно, пока идёт приём участников');
    const list = [
      ...new Set(uids.filter((u) => typeof u === 'string' && u.length > 0 && u.length <= 40)),
    ].slice(0, 5000);
    const client = this.redis.getClient();
    const names = new Map<string, string>();
    let excluded = 0;
    if (list.length === 0) return { excluded, names };
    await client
      .multi()
      .sadd(K.excluded(id), ...list)
      .expire(K.excluded(id), KEY_TTL_SEC)
      .exec();
    const profiles = await client.hmget(K.profiles(id), ...list);
    const m = client.multi();
    list.forEach((uid, i) => {
      const raw = profiles[i];
      m.srem(K.members(id), uid);
      if (!raw) return;
      excluded++;
      try {
        const p = JSON.parse(raw) as EntryProfile;
        names.set(uid, p.u);
        if (p.i) m.hincrby(K.ips(id), p.i, -1);
        const partner = parseSteamTradeUrl(p.d)?.partner;
        if (partner) m.hdel(K.trades(id), partner);
      } catch {
        /* профиль битый — достаточно убрать из участников */
      }
      m.hdel(K.profiles(id), uid);
    });
    await m.exec();
    const fromDb = await this.prisma.skinDropEntry.findMany({
      where: { dropId: id, twitchUserId: { in: list } },
      select: { twitchUserId: true, username: true },
    });
    for (const e of fromDb) if (!names.has(e.twitchUserId)) names.set(e.twitchUserId, e.username);
    await this.prisma.skinDropEntry.deleteMany({
      where: { dropId: id, twitchUserId: { in: list } },
    });
    // Лента последних входов — без исключённых
    const recent = await client.lrange(K.recent(id), 0, -1);
    const gone = new Set([...names.values()].map((n) => n.toLowerCase()));
    const kept = recent.filter((s) => {
      try {
        return !gone.has(String((JSON.parse(s) as { u: string }).u).toLowerCase());
      } catch {
        return true;
      }
    });
    if (kept.length !== recent.length) {
      const r = client.multi().del(K.recent(id));
      if (kept.length) r.rpush(K.recent(id), ...kept).expire(K.recent(id), KEY_TTL_SEC);
      await r.exec();
    }
    await this.prisma.skinDrop.update({
      where: { id },
      data: { entriesCount: await this.liveCount(id) },
    });
    this.invalidate(drop);
    return { excluded: Math.max(excluded, fromDb.length), names };
  }

  async drawNow(streamerId: string, id: string) {
    const drop = await this.ownDrop(streamerId, id);
    if (drop.status !== 'OPEN' && drop.status !== 'DRAWING')
      throw new BadRequestException('Раздача уже завершена');
    void this.draw(drop.id);
    return { ok: true };
  }

  async extend(streamerId: string, id: string, minutesRaw: unknown) {
    const drop = await this.ownDrop(streamerId, id);
    if (drop.status !== 'OPEN') throw new BadRequestException('Приём уже закрыт');
    if (drop.durationSec === 0)
      throw new BadRequestException('У раздачи нет таймера — разыграйте её кнопкой');
    const minutes = intIn(minutesRaw, 1, 60, 5);
    const base = Math.max(drop.endsAt.getTime(), Date.now());
    const endsAt = new Date(
      Math.min(base + minutes * 60_000, drop.startedAt.getTime() + 6 * 3600_000),
    );
    const updated = await this.prisma.skinDrop.update({ where: { id }, data: { endsAt } });
    this.invalidate(updated);
    return this.streamerView(updated);
  }

  async cancel(streamerId: string, id: string) {
    const drop = await this.ownDrop(streamerId, id);
    if (drop.status === 'FINISHED' || drop.status === 'CANCELLED')
      throw new BadRequestException('Раздача уже завершена');
    await this.redis.getClient().del(K.open(id));
    const updated = await this.prisma.skinDrop.update({
      where: { id },
      data: { status: 'CANCELLED' },
    });
    await this.fairness.finalizePublicDrawSession(id).catch(() => undefined);
    this.invalidate(updated);
    return this.streamerView(updated);
  }

  async setDelivered(streamerId: string, id: string, winnerId: string, delivered: unknown) {
    await this.ownDrop(streamerId, id);
    const winner = await this.prisma.skinDropWinner.findFirst({
      where: { id: winnerId, dropId: id },
    });
    if (!winner) throw new NotFoundException('Победитель не найден');
    const on = delivered === true;
    return this.prisma.skinDropWinner.update({
      where: { id: winnerId },
      data: { delivered: on, deliveredAt: on ? new Date() : null },
    });
  }

  /** Перевыбор одной копии приза: прежний победитель помечается REROLLED, бросок — новый, с тем же номером копии. */
  async reroll(streamerId: string, id: string, winnerId: string) {
    const drop = await this.ownDrop(streamerId, id);
    if (drop.status !== 'FINISHED')
      throw new BadRequestException('Перевыбор доступен после розыгрыша');
    const winner = await this.prisma.skinDropWinner.findFirst({
      where: { id: winnerId, dropId: id, status: 'WON' },
    });
    if (!winner) throw new NotFoundException('Победитель не найден');
    const locked = await this.redis.getClient().set(K.lock(id), 'reroll', 'EX', 120, 'NX');
    if (!locked) throw new BadRequestException('Розыгрыш уже идёт');
    try {
      const seed = await this.fairness.getSessionSeed(id);
      if (!seed) throw new Error('Нет сессии честности');
      const all = await this.prisma.skinDropWinner.findMany({
        where: { dropId: id },
        select: { twitchUserId: true },
      });
      const excluded = new Set(all.map((w) => w.twitchUserId));
      const entries = await this.prisma.skinDropEntry.findMany({
        where: { dropId: id },
        orderBy: { joinedAt: 'asc' },
      });
      const pool = entries.filter((e) => !excluded.has(e.twitchUserId));
      if (pool.length === 0) throw new BadRequestException('Больше некого выбрать');
      await this.prisma.skinDropWinner.update({
        where: { id: winnerId },
        data: { status: 'REROLLED' },
      });
      await this.prisma.fairnessRoll
        .updateMany({
          where: { giveawayId: id, rollIndex: winner.rollIndex },
          data: { outcome: 'REROLLED', rejectionReason: 'MANUAL_REROLL' },
        })
        .catch(() => undefined);
      // Те же зафиксированные веса, что и в основном розыгрыше
      const frozen = await this.fairness.getRemainingFrozenPool(id);
      const weights = new Map(frozen.map((f) => [f.twitchUserId, f.entryWeight]));
      const created = await this.rollOne(drop, seed.serverSeed, pool, winner.copyIndex, weights);
      this.invalidate(drop);
      return created;
    } finally {
      await this.redis.getClient().del(K.lock(id));
    }
  }

  private async ownDrop(streamerId: string, id: string): Promise<SkinDrop> {
    const drop = await this.prisma.skinDrop.findFirst({ where: { id, streamerId } });
    if (!drop) throw new NotFoundException('Раздача не найдена');
    return drop;
  }

  private streamerView(d: SkinDrop) {
    return {
      id: d.id,
      slug: d.slug,
      title: d.title,
      skinId: d.skinId,
      skinName: d.skinName,
      skinImage: d.skinImage,
      rarityColor: d.rarityColor,
      exterior: d.exterior,
      statTrak: d.statTrak,
      price: d.price,
      copies: d.copies,
      drawnCount: d.drawnCount,
      status: d.status,
      durationSec: d.durationSec,
      noTimer: d.durationSec === 0,
      startedAt: d.startedAt,
      endsAt: d.endsAt,
      autoDraw: d.autoDraw,
      delivery: d.delivery,
      needTrade: d.needTrade,
      needSiteLogin: d.needSiteLogin,
      deliverySite: d.deliverySite,
      siteRefUrl: d.siteRefUrl,
      minAccountAgeDays: d.minAccountAgeDays,
      minWatchMinutes: d.minWatchMinutes,
      minSteamLevel: d.minSteamLevel,
      maxPerIp: d.maxPerIp,
      luckMode: d.luckMode,
      neverWonOnly: d.neverWonOnly,
      entriesCount: d.entriesCount,
      drawnAt: d.drawnAt,
      createdAt: d.createdAt,
    };
  }

  /* ═══════════════════════ Публичная страница ═══════════════════════ */

  private async metaBySlug(slugValue: string): Promise<SkinDrop> {
    const cached = this.metaCache.get(slugValue);
    if (cached && Date.now() - cached.at < 2000) return cached.drop;
    const drop = await this.prisma.skinDrop.findUnique({ where: { slug: slugValue } });
    if (!drop) throw new NotFoundException('Раздача не найдена');
    this.metaCache.set(slugValue, { at: Date.now(), drop });
    return drop;
  }

  private invalidate(drop: Pick<SkinDrop, 'slug'>) {
    this.metaCache.delete(drop.slug);
    this.stateCache.delete(drop.slug);
  }

  private async liveCount(id: string): Promise<number> {
    return this.redis.getClient().scard(K.members(id));
  }

  /** Состояние страницы раздачи — одно на всех зрителей, кэш на секунду. */
  async publicState(slugValue: string) {
    const cached = this.stateCache.get(slugValue);
    if (cached && Date.now() - cached.at < STATE_CACHE_MS) return cached.value;
    const drop = await this.metaBySlug(slugValue);
    const client = this.redis.getClient();
    const [count, recentRaw, winners, streamer, seed] = await Promise.all([
      drop.status === 'OPEN' || drop.status === 'DRAWING'
        ? client.scard(K.members(drop.id))
        : Promise.resolve(drop.entriesCount),
      client.lrange(K.recent(drop.id), 0, 29),
      this.prisma.skinDropWinner.findMany({
        where: { dropId: drop.id },
        orderBy: [{ copyIndex: 'asc' }, { drawnAt: 'asc' }],
        select: {
          id: true,
          copyIndex: true,
          username: true,
          avatar: true,
          status: true,
          drawnAt: true,
          rollIndex: true,
        },
      }),
      this.prisma.streamer.findUnique({
        where: { id: drop.streamerId },
        select: { twitchUsername: true, twitchChannelName: true, twitchAvatar: true },
      }),
      this.fairness.getSessionSeed(drop.id),
    ]);
    let recent: { u: string; a: string | null; t: number }[] = [];
    if (recentRaw.length > 0) {
      recent = recentRaw.map((s) => JSON.parse(s) as { u: string; a: string | null; t: number });
    } else if (drop.status !== 'OPEN') {
      const rows = await this.prisma.skinDropEntry.findMany({
        where: { dropId: drop.id },
        orderBy: { joinedAt: 'desc' },
        take: 30,
        select: { username: true, avatar: true, joinedAt: true },
      });
      recent = rows.map((r) => ({ u: r.username, a: r.avatar, t: r.joinedAt.getTime() }));
    }
    const value = {
      slug: drop.slug,
      id: drop.id,
      title: drop.title,
      skin: {
        name: drop.skinName,
        image: drop.skinImage,
        rarityColor: drop.rarityColor,
        exterior: drop.exterior,
        statTrak: drop.statTrak,
        price: drop.price,
      },
      copies: drop.copies,
      drawnCount: drop.drawnCount,
      status: drop.status,
      startedAt: drop.startedAt,
      endsAt: drop.endsAt,
      noTimer: drop.durationSec === 0,
      autoDraw: drop.autoDraw,
      delivery: drop.delivery,
      needTrade: drop.needTrade,
      needSiteLogin: drop.needSiteLogin,
      deliverySite: drop.deliverySite,
      siteRefUrl: drop.siteRefUrl,
      requirements: {
        minAccountAgeDays: drop.minAccountAgeDays,
        minWatchMinutes: drop.minWatchMinutes,
        minSteamLevel: drop.minSteamLevel,
        neverWonOnly: drop.neverWonOnly,
      },
      luckMode: drop.luckMode,
      streamer: streamer
        ? {
            login: streamer.twitchUsername,
            name: streamer.twitchChannelName || streamer.twitchUsername,
            avatar: streamer.twitchAvatar,
          }
        : null,
      count,
      recent,
      winners,
      serverSeedHash: seed?.serverSeedHash ?? null,
      serverNow: Date.now(),
    };
    this.stateCache.set(slugValue, { at: Date.now(), value });
    return value;
  }

  async publicEntries(slugValue: string, q: string, offset: number) {
    const drop = await this.metaBySlug(slugValue);
    const where: Prisma.SkinDropEntryWhereInput = {
      dropId: drop.id,
      ...(q ? { username: { contains: q.replace(/^@/, ''), mode: 'insensitive' } } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.skinDropEntry.findMany({
        where,
        orderBy: { joinedAt: 'asc' },
        skip: Math.max(0, offset),
        take: 60,
        select: { username: true, avatar: true, joinedAt: true },
      }),
      this.prisma.skinDropEntry.count({ where }),
    ]);
    return { items, total };
  }

  /** Идущие раздачи всех каналов — для главной страницы. Кэш на 3 с. */
  async liveDrops() {
    if (this.liveCache && Date.now() - this.liveCache.at < 3000) return this.liveCache.value;
    const rows = await this.prisma.skinDrop.findMany({
      where: { status: { in: ['OPEN', 'DRAWING'] } },
      orderBy: { endsAt: 'asc' },
      take: 24,
      include: {
        streamer: { select: { twitchUsername: true, twitchChannelName: true, twitchAvatar: true } },
      },
    });
    const counts = await Promise.all(rows.map((d) => this.liveCount(d.id)));
    const value = rows.map((d, i) => ({
      slug: d.slug,
      skinName: d.skinName,
      skinImage: d.skinImage,
      rarityColor: d.rarityColor,
      exterior: d.exterior,
      statTrak: d.statTrak,
      price: d.price,
      copies: d.copies,
      status: d.status,
      endsAt: d.endsAt,
      noTimer: d.durationSec === 0,
      entriesCount: counts[i],
      streamer: {
        login: d.streamer.twitchUsername,
        name: d.streamer.twitchChannelName || d.streamer.twitchUsername,
        avatar: d.streamer.twitchAvatar,
      },
    }));
    this.liveCache = { at: Date.now(), value };
    return value;
  }

  async channelDrops(login: string) {
    const streamer = await this.prisma.streamer.findFirst({
      where: { twitchUsername: { equals: login, mode: 'insensitive' } },
      select: { id: true },
    });
    if (!streamer) return [];
    const rows = await this.prisma.skinDrop.findMany({
      where: { streamerId: streamer.id, status: { in: ['OPEN', 'DRAWING', 'FINISHED'] } },
      orderBy: { createdAt: 'desc' },
      take: 12,
      include: { winners: { where: { status: 'WON' }, orderBy: { copyIndex: 'asc' }, take: 1 } },
    });
    return rows.map((d) => ({
      slug: d.slug,
      skinName: d.skinName,
      skinImage: d.skinImage,
      rarityColor: d.rarityColor,
      exterior: d.exterior,
      statTrak: d.statTrak,
      price: d.price,
      copies: d.copies,
      drawnCount: d.drawnCount,
      status: d.status,
      entriesCount: d.entriesCount,
      endsAt: d.endsAt,
      winner: d.winners[0]
        ? { username: d.winners[0].username, avatar: d.winners[0].avatar }
        : null,
    }));
  }

  /* ═══════════════════════ Зритель ═══════════════════════ */

  private async viewerUser(viewer: ViewerIdentity) {
    return this.prisma.user.findUnique({
      where: { id: viewer.id },
      select: { id: true, twitchUserId: true, steamTradeUrl: true, twitchCreatedAt: true },
    });
  }

  /** Дата создания Twitch-аккаунта: из профиля, иначе из Twitch (и сохраняем, чтобы не спрашивать снова). */
  private async twitchCreatedAt(
    userId: string,
    twitchUserId: string,
    known: Date | null,
  ): Promise<Date | null> {
    if (known) return known;
    const tw = await this.twitch.getUserById(twitchUserId).catch(() => null);
    if (!tw?.created_at) return null;
    const at = new Date(tw.created_at);
    await this.prisma.user
      .update({ where: { id: userId }, data: { twitchCreatedAt: at } })
      .catch(() => undefined);
    return at;
  }

  /** Что видит зритель: вошёл ли, участвует ли, проходит ли условия. */
  async viewerState(slugValue: string, viewer: ViewerIdentity | null) {
    if (!viewer) return { loggedIn: false as const };
    const drop = await this.metaBySlug(slugValue);
    const user = await this.viewerUser(viewer);
    const parsedTrade = parseSteamTradeUrl(user?.steamTradeUrl);
    const [inRedis, inDb, checks] = await Promise.all([
      this.redis.getClient().sismember(K.members(drop.id), viewer.twitchUserId),
      this.prisma.skinDropEntry.findUnique({
        where: { dropId_twitchUserId: { dropId: drop.id, twitchUserId: viewer.twitchUserId } },
        select: { dropId: true },
      }),
      this.checkRequirements(drop, viewer, user?.twitchCreatedAt ?? null, user?.id ?? viewer.id),
    ]);
    // Уровень Steam можно проверить, только когда ссылка уже есть
    if (drop.minSteamLevel > 0 && parsedTrade && drop.status === 'OPEN') {
      const msg = await this.steamLevelBlocker(drop, parsedTrade.partner).catch(
        (e: Error) => e.message,
      );
      if (msg) checks.push(msg);
    }
    const won = await this.prisma.skinDropWinner.findFirst({
      where: { dropId: drop.id, twitchUserId: viewer.twitchUserId, status: 'WON' },
      select: { copyIndex: true },
    });
    return {
      loggedIn: true as const,
      username: viewer.twitchUsername,
      avatar: viewer.twitchAvatar,
      // Ссылку целиком не отдаём даже владельцу: экран может быть на стриме
      trade: maskTradeUrl(user?.steamTradeUrl),
      joined: inRedis === 1 || !!inDb,
      won: won ? { copyIndex: won.copyIndex } : null,
      blockers: checks,
    };
  }

  /** null — уровень подходит, иначе текст причины */
  private async steamLevelBlocker(drop: SkinDrop, partner: string): Promise<string | null> {
    if (drop.minSteamLevel <= 0) return null;
    const { level } = await this.steam.getLevel(partner);
    if (level === null) return 'Steam-профиль скрыт — откройте его, чтобы проверить уровень';
    if (level < drop.minSteamLevel)
      return `Нужен уровень Steam от ${drop.minSteamLevel} (у вас ${level})`;
    return null;
  }

  private async checkRequirements(
    drop: SkinDrop,
    viewer: ViewerIdentity,
    knownCreatedAt: Date | null,
    userId: string,
  ): Promise<string[]> {
    const out: string[] = [];
    const streamer = await this.prisma.streamer.findUnique({
      where: { id: drop.streamerId },
      select: { twitchChannelId: true },
    });
    if (streamer?.twitchChannelId === viewer.twitchUserId)
      out.push('Стример не может участвовать в своей раздаче');
    const blocked = await this.prisma.streamerBlockedUser.findUnique({
      where: {
        streamerId_twitchUserId: { streamerId: drop.streamerId, twitchUserId: viewer.twitchUserId },
      },
      select: { twitchUserId: true },
    });
    if (blocked) out.push('Вы в чёрном списке у стримера');
    else if (this.blockedUsers) {
      // Общий чёрный список — только если стример участвует в обмене и включил порог
      const net = await this.blockedUsers
        .entryBlock(drop.streamerId, viewer.twitchUserId)
        .catch(() => null);
      if (net?.kind === 'network')
        out.push(`Вход закрыт: вы в общем чёрном списке у ${net.channels} каналов`);
    }
    if (drop.minAccountAgeDays > 0) {
      const createdAt = await this.twitchCreatedAt(userId, viewer.twitchUserId, knownCreatedAt);
      const ageDays = createdAt ? Math.floor((Date.now() - createdAt.getTime()) / 86_400_000) : 0;
      if (ageDays < drop.minAccountAgeDays)
        out.push(`Twitch-аккаунту нужно не меньше ${drop.minAccountAgeDays} дн.`);
    }
    if (drop.minWatchMinutes > 0) {
      const cv = await this.prisma.channelViewer.findUnique({
        where: {
          streamerId_twitchUserId: {
            streamerId: drop.streamerId,
            twitchUserId: viewer.twitchUserId,
          },
        },
        select: { watchtimeMinutes: true },
      });
      const have = cv?.watchtimeMinutes ?? 0;
      if (have < drop.minWatchMinutes)
        out.push(`Нужно провести на канале ${drop.minWatchMinutes} мин (сейчас ${have})`);
    }
    if (
      drop.neverWonOnly &&
      (await hasEverWonOnChannel(this.prisma, drop.streamerId, viewer.twitchUserId))
    )
      out.push('Раздача только для тех, кто ещё не выигрывал на этом канале');
    return out;
  }

  async join(slugValue: string, viewer: ViewerIdentity, body: Record<string, unknown>, ip: string) {
    const drop = await this.metaBySlug(slugValue);
    if (drop.status !== 'OPEN' || drop.endsAt.getTime() <= Date.now())
      throw new BadRequestException('Приём участников закрыт');

    const user = await this.viewerUser(viewer);
    if (!user) throw new ForbiddenException('Войдите через Twitch');
    const blockers = await this.checkRequirements(drop, viewer, user.twitchCreatedAt, user.id);
    if (blockers.length) throw new ForbiddenException(blockers[0]);

    let deliveryValue: string | null = null;
    let siteLogin: string | null = null;
    let tradePartner = '';
    if (drop.needSiteLogin) {
      const login = typeof body.siteLogin === 'string' ? body.siteLogin.trim() : '';
      if (login.length < 2 || login.length > 64)
        throw new BadRequestException(`Укажите логин на ${drop.deliverySite ?? 'сайте'}`);
      siteLogin = login;
    }
    if (drop.needTrade) {
      const sent = typeof body.tradeUrl === 'string' && body.tradeUrl.trim() ? body.tradeUrl : null;
      const parsed = parseSteamTradeUrl(sent ?? user.steamTradeUrl);
      if (!parsed) throw new BadRequestException('Нужна ссылка на обмен Steam');
      // Сначала сохраняем ссылку в профиль: даже при отказе по уровню зритель потом увидит причину сразу
      if (parsed.url !== user.steamTradeUrl) {
        await this.prisma.user.update({
          where: { id: user.id },
          data: { steamTradeUrl: parsed.url, steamTradeUrlAt: new Date() },
        });
      }
      const steamBlock = await this.steamLevelBlocker(drop, parsed.partner);
      if (steamBlock) throw new ForbiddenException(steamBlock);
      deliveryValue = parsed.url;
      tradePartner = parsed.partner;
    }

    const now = Date.now();
    const profile: EntryProfile = {
      u: viewer.twitchUsername,
      a: viewer.twitchAvatar,
      t: now,
      d: deliveryValue,
      s: siteLogin,
      i: ipKey(ip) || null,
    };
    const res = (await this.redis
      .getClient()
      .eval(
        JOIN_LUA,
        8,
        K.members(drop.id),
        K.profiles(drop.id),
        K.ips(drop.id),
        K.trades(drop.id),
        K.recent(drop.id),
        K.pending,
        K.open(drop.id),
        K.excluded(drop.id),
        viewer.twitchUserId,
        JSON.stringify(profile),
        ipKey(ip),
        String(drop.maxPerIp),
        tradePartner,
        JSON.stringify({ u: viewer.twitchUsername, a: viewer.twitchAvatar, t: now }),
        JSON.stringify({ id: drop.id, uid: viewer.twitchUserId, ...profile }),
        String(KEY_TTL_SEC),
      )) as number;

    if (res === -1)
      throw new ForbiddenException('С этого подключения уже участвует слишком много аккаунтов');
    if (res === -2)
      throw new ForbiddenException('Этот Steam-аккаунт уже участвует с другого Twitch');
    if (res === -3) throw new BadRequestException('Приём участников закрыт');
    if (res === -4) throw new ForbiddenException('Стример исключил вас из этой раздачи');
    this.stateCache.delete(drop.slug);
    return { joined: true, already: res === 0 };
  }

  /* ═══════════════════════ Фоновая работа ═══════════════════════ */

  /** Пачками переносим входы из Redis в базу. */
  async flushPending(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    const client = this.redis.getClient();
    try {
      for (let round = 0; round < 20; round++) {
        const raw = (await client.lpop(K.pending, FLUSH_BATCH)) as string[] | null;
        if (!raw || raw.length === 0) break;
        const parsed = raw
          .map((s) => {
            try {
              return JSON.parse(s) as { id: string; uid: string } & EntryProfile;
            } catch {
              return null;
            }
          })
          .filter((r): r is { id: string; uid: string } & EntryProfile => !!r);
        // Исключённых радаром не возвращаем в базу, даже если их вход ещё ждал в очереди
        const excludedBy = new Map(
          await Promise.all(
            [...new Set(parsed.map((r) => r.id))].map(
              async (id) => [id, new Set(await client.smembers(K.excluded(id)))] as const,
            ),
          ),
        );
        const rows = parsed.filter((r) => !excludedBy.get(r.id)?.has(r.uid));
        const insert = (list: typeof rows) =>
          this.prisma.skinDropEntry.createMany({
            data: list.map((r) => ({
              dropId: r.id,
              twitchUserId: r.uid,
              username: r.u,
              avatar: r.a,
              deliveryValue: r.d,
              siteLogin: r.s ?? null,
              ipHash: r.i ?? null,
              joinedAt: new Date(r.t),
            })),
            skipDuplicates: true,
          });
        try {
          try {
            await insert(rows);
          } catch (err) {
            // Раздачу удалили, пока её входы ждали в очереди: эти входы выбрасываем, остальные сохраняем
            const ids = [...new Set(rows.map((r) => r.id))];
            const alive = new Set(
              (
                await this.prisma.skinDrop.findMany({
                  where: { id: { in: ids } },
                  select: { id: true },
                })
              ).map((d) => d.id),
            );
            if (alive.size === ids.length) throw err;
            const keep = rows.filter((r) => alive.has(r.id));
            if (keep.length) await insert(keep);
            this.logger.warn(`Входы удалённых раздач отброшены: ${rows.length - keep.length}`);
          }
        } catch (err) {
          // База недоступна — возвращаем пачку в начало очереди, попробуем на следующем тике
          await client.lpush(K.pending, ...raw.reverse());
          throw err;
        }
        const ids = [...new Set(rows.map((r) => r.id))];
        await Promise.all(
          ids.map(async (id) => {
            const count = await client.scard(K.members(id));
            await this.prisma.skinDrop
              .update({ where: { id }, data: { entriesCount: count } })
              .catch(() => undefined);
          }),
        );
        if (raw.length < FLUSH_BATCH) break;
      }
    } catch (err) {
      this.logger.warn(
        `Перенос входов в базу не удался: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.flushing = false;
    }
  }

  /** Все участники раздачи из Redis → в базу (дубли пропускаются). */
  private async persistFromRedis(id: string): Promise<void> {
    const profiles = await this.redis.getClient().hgetall(K.profiles(id));
    const rows = Object.entries(profiles)
      .map(([uid, raw]) => {
        try {
          const p = JSON.parse(raw) as EntryProfile;
          return {
            dropId: id,
            twitchUserId: uid,
            username: p.u,
            avatar: p.a,
            deliveryValue: p.d,
            siteLogin: p.s ?? null,
            ipHash: p.i ?? null,
            joinedAt: new Date(p.t),
          };
        } catch {
          return null;
        }
      })
      .filter((r): r is NonNullable<typeof r> => !!r);
    for (let i = 0; i < rows.length; i += FLUSH_BATCH) {
      await this.prisma.skinDropEntry.createMany({
        data: rows.slice(i, i + FLUSH_BATCH),
        skipDuplicates: true,
      });
    }
  }

  /** Раз в 2 с: раздачи с истёкшим таймером и автоматическим розыгрышем, а также недоигранные. */
  private async tick() {
    try {
      const now = new Date();
      const due = await this.prisma.skinDrop.findMany({
        where: {
          OR: [
            { status: 'OPEN', autoDraw: true, endsAt: { lte: now } },
            { status: 'DRAWING', updatedAt: { lt: new Date(now.getTime() - 20_000) } },
          ],
        },
        select: { id: true },
        take: 5,
      });
      for (const d of due) void this.draw(d.id);
      // Таймер истёк, а автоматического розыгрыша нет — просто закрываем приём
      const closed = await this.prisma.skinDrop.findMany({
        where: { status: 'OPEN', autoDraw: false, endsAt: { lte: now } },
        select: { id: true, slug: true },
        take: 20,
      });
      for (const d of closed) {
        const del = await this.redis.getClient().del(K.open(d.id));
        if (del) this.invalidate(d);
      }
    } catch (err) {
      this.logger.warn(`Планировщик раздач: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Розыгрыш всех копий приза. Повторный запуск продолжает с того места, где остановились. */
  async draw(id: string): Promise<void> {
    const client = this.redis.getClient();
    const locked = await client.set(K.lock(id), 'draw', 'EX', 600, 'NX');
    if (!locked) return;
    try {
      const drop = await this.prisma.skinDrop.findUnique({ where: { id } });
      if (!drop || (drop.status !== 'OPEN' && drop.status !== 'DRAWING')) return;

      await client.del(K.open(id));
      let current = await this.prisma.skinDrop.update({
        where: { id },
        data: { status: 'DRAWING' },
      });
      this.invalidate(current);
      // Полный список — в Redis. Досохраняем его в базу сами, не полагаясь на фоновый перенос:
      // пачка может быть «в пути» в другом процессе, и тогда кто-то выпал бы из пула.
      await this.persistFromRedis(id);

      const seed = await this.fairness.getSessionSeed(id);
      if (!seed) throw new Error('Нет сессии честности');
      const excludedIds = await client.smembers(K.excluded(id));
      if (excludedIds.length)
        await this.prisma.skinDropEntry.deleteMany({
          where: { dropId: id, twitchUserId: { in: excludedIds } },
        });
      const entries = await this.prisma.skinDropEntry.findMany({
        where: { dropId: id },
        orderBy: { joinedAt: 'asc' },
      });
      await this.prisma.skinDrop.update({ where: { id }, data: { entriesCount: entries.length } });

      // Веса берём из зафиксированного пула: там уже учтён баланс удачи
      const weights = new Map<string, number>();
      if (entries.length > 0) {
        const frozen = await this.fairness.syncPublicPoolEntries(
          id,
          entries.map((e) => ({
            twitchUserId: e.twitchUserId,
            twitchUsername: e.username,
            entryWeight: 1,
            entryTimestamp: e.joinedAt,
          })),
        );
        for (const f of frozen.entries) weights.set(f.twitchUserId, f.entryWeight);
      }

      const already = await this.prisma.skinDropWinner.findMany({
        where: { dropId: id },
        select: { twitchUserId: true, copyIndex: true, status: true },
      });
      const excluded = new Set(already.map((w) => w.twitchUserId));
      let pool = entries.filter((e) => !excluded.has(e.twitchUserId));
      const wonCopies = new Set(already.filter((w) => w.status === 'WON').map((w) => w.copyIndex));

      for (let copy = 1; copy <= drop.copies; copy++) {
        if (wonCopies.has(copy)) continue;
        if (pool.length === 0) break;
        const winner = await this.rollOne(drop, seed.serverSeed, pool, copy, weights);
        pool = pool.filter((e) => e.twitchUserId !== winner.twitchUserId);
        current = await this.prisma.skinDrop.update({ where: { id }, data: { drawnCount: copy } });
        this.invalidate(current);
      }

      current = await this.prisma.skinDrop.update({
        where: { id },
        data: { status: 'FINISHED', drawnAt: new Date() },
      });
      await this.fairness.finalizePublicDrawSession(id);
      this.invalidate(current);
    } catch (err) {
      // Например, drand недоступен — статус DRAWING остаётся, планировщик продолжит через 20 с
      this.logger.warn(
        `Розыгрыш раздачи ${id} прерван: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      await client.del(K.lock(id));
    }
  }

  private async rollOne(
    drop: SkinDrop,
    serverSeed: string,
    pool: {
      twitchUserId: string;
      username: string;
      avatar: string | null;
      deliveryValue: string | null;
      siteLogin: string | null;
      joinedAt: Date;
    }[],
    copyIndex: number,
    weights: Map<string, number>,
  ) {
    const roll = await this.fairness.executeAndRecordRoll({
      giveawayId: drop.id,
      serverSeed,
      poolCandidates: pool.map((e) => ({
        twitchUserId: e.twitchUserId,
        twitchUsername: e.username,
        entryWeight: weights.get(e.twitchUserId) ?? 1,
        entryTimestamp: e.joinedAt,
      })),
      outcome: 'WON',
    });
    const entry = pool.find((e) => e.twitchUserId === roll.picked.twitchUserId);
    if (!entry) throw new Error(`Билет #${roll.rollView.winningTicket} не найден среди участников`);
    return this.prisma.skinDropWinner.create({
      data: {
        dropId: drop.id,
        copyIndex,
        twitchUserId: entry.twitchUserId,
        username: entry.username,
        avatar: entry.avatar,
        deliveryValue: entry.deliveryValue,
        siteLogin: entry.siteLogin,
        rollIndex: roll.rollIndex,
      },
    });
  }
}
