import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { ViewerStatsService } from './viewer-stats.service.js';

/**
 * Watchtime — время на стриме, как у ботов вроде StreamElements:
 *  - раз в минуту Helix Get Streams говорит, кто из стримеров сейчас в эфире (app token);
 *  - у каждого эфира Helix Get Chatters отдаёт, кто подключён к чату
 *    (токен стримера со scope moderator:read:chatters, moderator_id = сам стример);
 *  - кто был в чате и на прошлой проверке, получает время между проверками. Писать не обязательно.
 * Оффлайн время не идёт. Анонимных зрителей (без входа в Twitch) API не отдаёт — их не посчитать.
 * Серия: эфиры подряд, на каждом из которых зритель пробыл не меньше 10 минут.
 */

const TICK_MS = 60_000;
/** Пропущенная проверка (рестарт, сбой) не даёт больше двух минут за раз */
const MAX_CREDIT_SEC = 120;
/** Столько нужно пробыть на эфире, чтобы он засчитался в серию */
const STREAK_MIN_SEC = 10 * 60;
const MAX_CHATTER_PAGES = 100;
const CONCURRENCY = 4;
const LOCK_KEY = 'wt:tick:lock';
const LIVE_SET = 'wt:live';
const liveKey = (ch: string) => `wt:live:${ch}`;
const hereKey = (ch: string) => `wt:here:${ch}`;
const streamSecKey = (ch: string, streamId: string) => `wt:ss:${ch}:${streamId}`;
const statusKey = (streamerId: string) => `wt:status:${streamerId}`;

/** Боты и сервисы чата — не зрители */
const BOTS = new Set([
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
]);

export type WatchtimeStatus = 'ok' | 'offline' | 'noscope' | 'error' | 'unknown';

type LiveStream = { id: string; startedAt: string; title: string };
type StreamerRow = {
  id: string;
  twitchChannelId: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: Date;
};

export type WatchingNow = {
  channelId: string;
  since: number;
  streamStartedAt: string;
  title: string;
};

@Injectable()
export class WatchtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WatchtimeService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly twitch: TwitchService,
    private readonly crypto: CryptoService,
    private readonly config: ConfigService,
    private readonly stats: ViewerStatsService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    setTimeout(() => void this.tick(), 5_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Где зритель сейчас смотрит эфир (по последней проверке) */
  async watchingNow(twitchUserId: string): Promise<WatchingNow[]> {
    const client = this.redis.getClient();
    const channels = await client.smembers(LIVE_SET);
    if (channels.length === 0) return [];
    const p = client.pipeline();
    for (const ch of channels) {
      p.hget(hereKey(ch), twitchUserId);
      p.hgetall(liveKey(ch));
    }
    const res = (await p.exec()) ?? [];
    const out: WatchingNow[] = [];
    channels.forEach((ch, i) => {
      const since = Number(res[i * 2]?.[1] ?? NaN);
      const live = (res[i * 2 + 1]?.[1] ?? {}) as Record<string, string>;
      if (!Number.isFinite(since) || !live.streamId) return;
      out.push({
        channelId: ch,
        since,
        streamStartedAt: live.startedAt ?? '',
        title: live.title ?? '',
      });
    });
    return out;
  }

  /** Считается ли watchtime на канале и почему нет */
  async status(streamerId: string): Promise<WatchtimeStatus> {
    return (
      ((await this.redis.getClient().get(statusKey(streamerId))) as WatchtimeStatus | null) ??
      'unknown'
    );
  }

  /* ---------- Проверка раз в минуту ---------- */

  async tick(): Promise<void> {
    if (this.running) return;
    const client = this.redis.getClient();
    // Несколько экземпляров API — проверяет только один
    const got = await client.set(LOCK_KEY, String(process.pid), 'EX', 50, 'NX').catch(() => null);
    if (!got) return;
    this.running = true;
    try {
      const streamers = await this.prisma.streamer.findMany({
        where: { isActive: true },
        select: {
          id: true,
          twitchChannelId: true,
          accessToken: true,
          refreshToken: true,
          tokenExpiresAt: true,
        },
      });
      const live = await this.liveStreams(streamers.map((s) => s.twitchChannelId));
      if (!live) return; // Twitch не ответил — ничего не трогаем, сессии не рвём

      const queue = [...streamers];
      const worker = async () => {
        while (queue.length > 0) {
          const s = queue.shift();
          if (!s) break;
          const channelId = s.twitchChannelId;
          await this.channelTick(s, live.get(channelId) ?? null).catch((err) =>
            this.logger.warn(
              `watchtime ${channelId}: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    } catch (err) {
      this.logger.warn(`watchtime tick: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.running = false;
    }
  }

  private async channelTick(s: StreamerRow, stream: LiveStream | null): Promise<void> {
    const client = this.redis.getClient();
    const ch = s.twitchChannelId;
    const prev = await client.hgetall(liveKey(ch));
    const prevStream = prev.streamId || '';

    // Эфир закончился или начался новый — закрываем прошлый (серии) и сессии зрителей
    if (prevStream && prevStream !== stream?.id) {
      await this.finishStream(s.id, ch, prevStream);
      await client.multi().del(hereKey(ch)).del(liveKey(ch)).srem(LIVE_SET, ch).exec();
    }
    if (!stream) {
      await client.set(statusKey(s.id), 'offline', 'EX', 600);
      return;
    }

    const chatters = await this.chatters(s);
    if (chatters === 'noscope' || chatters === 'error') {
      await client.set(statusKey(s.id), chatters, 'EX', 600);
      return;
    }

    const now = Date.now();
    const lastTick = Number(prev.tickAt ?? NaN);
    const sameStream = prevStream === stream.id;
    const credit =
      sameStream && Number.isFinite(lastTick)
        ? Math.max(0, Math.min(MAX_CREDIT_SEC, Math.round((now - lastTick) / 1000)))
        : 0;

    const before = sameStream ? await client.hgetall(hereKey(ch)) : {};
    const here: Record<string, string> = {};
    const stayed: string[] = [];
    for (const c of chatters) {
      if (c.id === ch || BOTS.has(c.login)) continue;
      const since = before[c.id];
      here[c.id] = since ?? String(now);
      // Время получает тот, кто был в чате и на прошлой проверке
      if (since) stayed.push(c.id);
    }

    if (credit > 0 && stayed.length > 0) {
      await this.stats.creditWatch(s.id, ch, stayed, credit);
      const p = client.pipeline();
      for (const uid of stayed) p.hincrby(streamSecKey(ch, stream.id), uid, credit);
      p.expire(streamSecKey(ch, stream.id), 2 * 24 * 60 * 60);
      await p.exec();
    }

    const m = client.multi().del(hereKey(ch));
    const entries = Object.entries(here);
    for (let i = 0; i < entries.length; i += 1000)
      m.hset(hereKey(ch), Object.fromEntries(entries.slice(i, i + 1000)));
    m.expire(hereKey(ch), 5 * 60)
      .hset(liveKey(ch), {
        streamId: stream.id,
        startedAt: stream.startedAt,
        title: stream.title.slice(0, 140),
        tickAt: String(now),
      })
      .expire(liveKey(ch), 2 * 24 * 60 * 60)
      .sadd(LIVE_SET, ch)
      .set(statusKey(s.id), 'ok', 'EX', 600);
    await m.exec();
  }

  /** Эфир закрыт: кто пробыл ≥ 10 мин — серия +1, остальные с серией — сброс */
  private async finishStream(streamerId: string, ch: string, streamId: string): Promise<void> {
    const client = this.redis.getClient();
    const secs = await client.hgetall(streamSecKey(ch, streamId));
    const attended = Object.entries(secs)
      .filter(([, v]) => (parseInt(v, 10) || 0) >= STREAK_MIN_SEC)
      .map(([uid]) => uid);
    // Повторно этот эфир не закрываем
    const first = await client.set(`wt:done:${ch}:${streamId}`, '1', 'EX', 2 * 24 * 60 * 60, 'NX');
    if (!first) return;
    await this.prisma.$transaction(async (tx) => {
      if (attended.length > 0) {
        await tx.$executeRaw`
          INSERT INTO "ChannelViewer" ("streamerId", "twitchUserId", "updatedAt")
          SELECT ${streamerId}, uid, NOW() FROM unnest(${attended}::text[]) AS uid
          ON CONFLICT ("streamerId", "twitchUserId") DO NOTHING`;
      }
      await tx.$executeRaw`
        UPDATE "ChannelViewer" SET
          "currentStreak" = CASE WHEN "twitchUserId" = ANY(${attended}::text[]) THEN "currentStreak" + 1 ELSE 0 END,
          "bestStreak" = GREATEST("bestStreak", CASE WHEN "twitchUserId" = ANY(${attended}::text[]) THEN "currentStreak" + 1 ELSE 0 END),
          "updatedAt" = NOW()
        WHERE "streamerId" = ${streamerId}
          AND ("currentStreak" > 0 OR "twitchUserId" = ANY(${attended}::text[]))`;
    });
    await client.del(streamSecKey(ch, streamId));
    this.logger.log(`watchtime: эфир ${streamId} на ${ch} закрыт, серия у ${attended.length}`);
  }

  /* ---------- Twitch ---------- */

  private clientId(): string {
    return this.config.get<string>('TWITCH_CLIENT_ID') ?? '';
  }

  /** Эфиры каналов; null — Twitch не ответил */
  private async liveStreams(channelIds: string[]): Promise<Map<string, LiveStream> | null> {
    const out = new Map<string, LiveStream>();
    if (channelIds.length === 0) return out;
    const token = await this.twitch.getAppAccessToken();
    if (!token || !this.clientId()) return null;
    for (let i = 0; i < channelIds.length; i += 100) {
      const url = new URL('https://api.twitch.tv/helix/streams');
      url.searchParams.set('type', 'live');
      url.searchParams.set('first', '100');
      for (const id of channelIds.slice(i, i + 100)) url.searchParams.append('user_id', id);
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, 'Client-Id': this.clientId() },
      }).catch(() => null);
      if (!res?.ok) {
        this.logger.warn(`watchtime: Get Streams ${res?.status ?? 'network'}`);
        return null;
      }
      const body = (await res.json()) as {
        data?: Array<{
          id: string;
          user_id: string;
          type: string;
          started_at: string;
          title?: string;
        }>;
      };
      for (const s of body.data ?? []) {
        if (s.type === 'live')
          out.set(s.user_id, { id: s.id, startedAt: s.started_at, title: s.title ?? '' });
      }
    }
    return out;
  }

  /** Кто подключён к чату канала. moderator_id = сам стример, его токен */
  private async chatters(
    s: StreamerRow,
  ): Promise<Array<{ id: string; login: string }> | 'noscope' | 'error'> {
    let token = await this.userToken(s);
    if (!token) return 'error';
    const out: Array<{ id: string; login: string }> = [];
    let cursor = '';
    for (let page = 0; page < MAX_CHATTER_PAGES; page++) {
      const url = new URL('https://api.twitch.tv/helix/chat/chatters');
      url.searchParams.set('broadcaster_id', s.twitchChannelId);
      url.searchParams.set('moderator_id', s.twitchChannelId);
      url.searchParams.set('first', '1000');
      if (cursor) url.searchParams.set('after', cursor);
      let res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, 'Client-Id': this.clientId() },
      }).catch(() => null);
      if (res?.status === 401) {
        const text = await res.text().catch(() => '');
        // Токена нет нужного разрешения — стример должен перезайти
        if (/scope/i.test(text)) return 'noscope';
        token = await this.userToken(s, true);
        if (!token) return 'error';
        res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}`, 'Client-Id': this.clientId() },
        }).catch(() => null);
        if (res?.status === 401) return 'noscope';
      }
      if (!res?.ok) {
        this.logger.warn(
          `watchtime: Get Chatters ${s.twitchChannelId} ${res?.status ?? 'network'}`,
        );
        return 'error';
      }
      const body = (await res.json()) as {
        data?: Array<{ user_id: string; user_login: string }>;
        pagination?: { cursor?: string };
      };
      for (const c of body.data ?? [])
        out.push({ id: c.user_id, login: (c.user_login ?? '').toLowerCase() });
      cursor = body.pagination?.cursor ?? '';
      if (!cursor) break;
    }
    return out;
  }

  /** Токен стримера; обновляем заранее или по 401 */
  private async userToken(s: StreamerRow, force = false): Promise<string | null> {
    const plain = (v: string) => (this.crypto.isEncrypted(v) ? this.crypto.decrypt(v) : v);
    try {
      if (!force && s.tokenExpiresAt.getTime() - Date.now() > 5 * 60_000)
        return plain(s.accessToken);
      const refreshed = await this.twitch.refreshUserToken(plain(s.refreshToken));
      if (!refreshed) return null;
      const expiresAt = new Date(Date.now() + refreshed.expiresIn * 1000);
      await this.prisma.streamer.update({
        where: { id: s.id },
        data: {
          accessToken: this.crypto.encrypt(refreshed.accessToken),
          refreshToken: this.crypto.encrypt(refreshed.refreshToken),
          tokenExpiresAt: expiresAt,
        },
      });
      s.accessToken = refreshed.accessToken;
      s.refreshToken = refreshed.refreshToken;
      s.tokenExpiresAt = expiresAt;
      return refreshed.accessToken;
    } catch {
      return null;
    }
  }
}
