import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';

/** Как часто переносим накопленное из Redis в базу. */
const FLUSH_MS = 10_000;
const FLUSH_BATCH = 1000;
const CHANNEL_CACHE_MS = 5 * 60_000;

const pendKey = (channelId: string, uid: string) => `viewer:pend:${channelId}:${uid}`;
const DIRTY = 'viewer:dirty';

export type ViewerStats = { messages: number; watchMinutes: number };

const TG_COMMAND_RE = /^\s*!(?:тг|tg)\s+(\S+)/i;
const TG_USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

/**
 * Telegram из команды «!тг @ник» / «!tg t.me/ник» / «!тг ник».
 * Возвращает «@ник» или null, если это не команда или ник не похож на Telegram.
 */
export function extractTelegramHandle(message: string): string | null {
  const m = TG_COMMAND_RE.exec(message ?? '');
  if (!m) return null;
  const raw = m[1]
    .replace(/^https?:\/\//i, '')
    .replace(/^(?:t|telegram)\.me\//i, '')
    .replace(/^@/, '')
    .replace(/[/?#].*$/, '');
  return TG_USERNAME_RE.test(raw) ? `@${raw}` : null;
}

/**
 * Статистика зрителя на канале стримера — для правил «Сообщений в чате» и «Watchtime».
 * Источник правды — таблица ChannelViewer (история + всё, что накопилось); свежие сообщения
 * сначала копятся в Redis и раз в 10 с переносятся в базу, при чтении складываем одно с другим.
 * Watchtime начисляет WatchtimeService: время, пока зритель в чате канала и стример в лайве
 * (Helix Get Chatters раз в минуту). Писать в чат для этого не нужно.
 */
@Injectable()
export class ViewerStatsService implements OnModuleDestroy {
  private readonly logger = new Logger(ViewerStatsService.name);
  private readonly channelToStreamer = new Map<string, { id: string | null; at: number }>();
  private readonly timer = setInterval(() => void this.flush(), FLUSH_MS);
  private flushing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }

  /** Каждое сообщение в чате канала: +1 сообщение. Время сообщения не дают. */
  async track(channelId: string, twitchUserId: string): Promise<void> {
    const streamerId = await this.streamerIdFor(channelId);
    if (!streamerId) return;
    const pk = pendKey(channelId, twitchUserId);
    await this.redis
      .getClient()
      .multi()
      .hincrby(pk, 'msg', 1)
      .expire(pk, 7 * 24 * 60 * 60)
      .sadd(DIRTY, `${streamerId}|${channelId}|${twitchUserId}`)
      .exec();
  }

  /** Зрители просидели на стриме ещё sec секунд — копим, в базу уйдёт со следующим переносом. */
  async creditWatch(
    streamerId: string,
    channelId: string,
    twitchUserIds: string[],
    sec: number,
  ): Promise<void> {
    if (sec <= 0 || twitchUserIds.length === 0) return;
    const client = this.redis.getClient();
    for (let i = 0; i < twitchUserIds.length; i += 500) {
      const m = client.multi();
      for (const uid of twitchUserIds.slice(i, i + 500)) {
        const pk = pendKey(channelId, uid);
        m.hincrby(pk, 'sec', sec)
          .expire(pk, 7 * 24 * 60 * 60)
          .sadd(DIRTY, `${streamerId}|${channelId}|${uid}`);
      }
      await m.exec();
    }
  }

  /** Ещё не перенесённые в базу секунды просмотра — для живого счётчика */
  async pendingSec(channelId: string, twitchUserId: string): Promise<number> {
    const v = await this.redis.getClient().hget(pendKey(channelId, twitchUserId), 'sec');
    return Math.max(0, parseInt(v ?? '0', 10) || 0);
  }

  /**
   * Зритель написал «!тг @ник» в чате канала — запоминаем его Telegram за ним на этом канале.
   * Привязывается только к автору сообщения, чужой ник так не привязать.
   */
  async bindTelegram(channelId: string, twitchUserId: string, handle: string): Promise<void> {
    const streamerId = await this.streamerIdFor(channelId);
    if (!streamerId) return;
    const now = new Date();
    await this.prisma.channelViewer.upsert({
      where: { streamerId_twitchUserId: { streamerId, twitchUserId } },
      create: { streamerId, twitchUserId, telegram: handle, telegramAt: now },
      update: { telegram: handle, telegramAt: now },
    });
  }

  /** Сообщения и watchtime зрителя на канале: база + ещё не перенесённое. */
  async get(streamerId: string, channelId: string, twitchUserId: string): Promise<ViewerStats> {
    const [row, pend] = await Promise.all([
      this.prisma.channelViewer.findUnique({
        where: { streamerId_twitchUserId: { streamerId, twitchUserId } },
        select: { messagesCount: true, watchtimeMinutes: true },
      }),
      channelId
        ? this.redis.getClient().hgetall(pendKey(channelId, twitchUserId))
        : Promise.resolve({} as Record<string, string>),
    ]);
    const pMsg = parseInt(pend?.msg ?? '0', 10) || 0;
    const pSec = parseInt(pend?.sec ?? '0', 10) || 0;
    return {
      messages: (row?.messagesCount ?? 0) + Math.max(0, pMsg),
      watchMinutes: (row?.watchtimeMinutes ?? 0) + Math.max(0, Math.floor(pSec / 60)),
    };
  }

  private async streamerIdFor(channelId: string): Promise<string | null> {
    const hit = this.channelToStreamer.get(channelId);
    if (hit && Date.now() - hit.at < CHANNEL_CACHE_MS) return hit.id;
    const s = await this.prisma.streamer.findUnique({
      where: { twitchChannelId: channelId },
      select: { id: true },
    });
    this.channelToStreamer.set(channelId, { id: s?.id ?? null, at: Date.now() });
    return s?.id ?? null;
  }

  /** Переносит накопленное в ChannelViewer. Вычитаем ровно перенесённое — новые сообщения не теряются. */
  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      const client = this.redis.getClient();
      const members = (await client.spop(DIRTY, FLUSH_BATCH)) as unknown as string[] | null;
      if (!members || members.length === 0) return;
      for (const m of members) {
        const [streamerId, channelId, uid] = m.split('|');
        if (!streamerId || !channelId || !uid) continue;
        const pk = pendKey(channelId, uid);
        const pend = await client.hgetall(pk);
        const msg = parseInt(pend.msg ?? '0', 10) || 0;
        const minutes = Math.floor((parseInt(pend.sec ?? '0', 10) || 0) / 60);
        if (msg <= 0 && minutes <= 0) continue;
        try {
          await this.prisma.$executeRaw`
            INSERT INTO "ChannelViewer" ("streamerId", "twitchUserId", "messagesCount", "watchtimeMinutes", "currentStreak", "bestStreak", "updatedAt")
            VALUES (${streamerId}, ${uid}, ${msg}, ${minutes}, 0, 0, NOW())
            ON CONFLICT ("streamerId", "twitchUserId") DO UPDATE SET
              "messagesCount" = "ChannelViewer"."messagesCount" + EXCLUDED."messagesCount",
              "watchtimeMinutes" = "ChannelViewer"."watchtimeMinutes" + EXCLUDED."watchtimeMinutes",
              "updatedAt" = NOW()`;
          await client
            .multi()
            .hincrby(pk, 'msg', -msg)
            .hincrby(pk, 'sec', -minutes * 60)
            .exec();
        } catch (err) {
          await client.sadd(DIRTY, m);
          this.logger.warn(
            `viewer stats flush ${uid}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      this.logger.warn(`viewer stats flush: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.flushing = false;
    }
  }
}
