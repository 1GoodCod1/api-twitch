import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  OnModuleDestroy,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { RedisService } from '../redis/redis.service.js';
import { PublicService } from '../public/public.service.js';
import { CreatePublicGiveawayDto } from './dto/public-giveaway.dto.js';
import { PublicGiveawayAntiSpamService } from './public-giveaway-anti-spam.service.js';
import {
  PUBG_KEYS,
  PUBG_MAX_WINNERS,
  PUBG_MAX_ACTIVE_PER_CHANNEL,
  PUBG_MEMBER_SEP,
  PUBG_REDIS_CHANNELS,
  PUBG_MAX_RESPONSE_LEN,
  PUBG_TTL_SEC,
  type PublicGiveawayMeta,
  type PublicGiveawayView,
  type PublicGiveawayWinner,
  type PublicGiveawayDrawState,
} from './public-giveaway.constants.js';
import type { ChatMessageEvent } from '../twitch-chat/chat-message-event.types.js';

/**
 * Жизненный цикл публичных (эфемерных) розыгрышей — только Redis.
 * Резолв ника канала через PublicService (app-token), регистрация участников
 * идёт в горячем пути (PublicGiveawayChatProcessor). Победитель — SRANDMEMBER.
 */
@Injectable()
export class PublicGiveawayService implements OnModuleDestroy {
  private readonly logger = new Logger(PublicGiveawayService.name);
  /** Таймеры авто-стопа набора (живут на инстансе, создавшем розыгрыш). */
  private readonly endTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly redis: RedisService,
    private readonly publicService: PublicService,
    private readonly antiSpam: PublicGiveawayAntiSpamService,
  ) {}

  onModuleDestroy(): void {
    for (const t of this.endTimers.values()) clearTimeout(t);
    this.endTimers.clear();
  }

  async create(dto: CreatePublicGiveawayDto, clientIp = 'unknown'): Promise<{
    id: string;
    ownerToken: string;
    channelId: string;
    channelLogin: string;
    keywords: string[];
    anyMessage: boolean;
    winnersCount: number;
    endsAt?: number;
  }> {
    const anyMessage = !!dto.anyMessage;
    const keywords = anyMessage ? [] : this.normalizeKeywords(dto.keyword ?? '');
    if (!anyMessage && keywords.length === 0) {
      throw new BadRequestException('Укажите ключевое слово или включите «любое сообщение»');
    }

    const channelInput = dto.channel.replace(/^@/, '').trim();
    this.antiSpam.assertNotBot(dto._hp);
    this.antiSpam.assertChannelLoginFormat(channelInput);
    await this.antiSpam.assertCanCreate(clientIp, channelInput);

    // Резолв ника канала → channelId (app-token, ToS-safe Helix).
    const user = await this.publicService.findTwitchUserByUsername(channelInput);

    const activeOnChannel = await this.redis.scard(PUBG_KEYS.login(user.login));
    if (activeOnChannel >= PUBG_MAX_ACTIVE_PER_CHANNEL) {
      throw new BadRequestException('На этом канале уже идёт отбор. Подождите завершения.');
    }

    const id = crypto.randomUUID();
    const ownerToken = crypto.randomBytes(24).toString('hex');
    const winnersCount = Math.min(PUBG_MAX_WINNERS, Math.max(1, dto.winnersCount ?? 1));
    const createdAt = Date.now();
    const durationSec = dto.durationSec && dto.durationSec > 0 ? Math.floor(dto.durationSec) : 0;
    const endsAt = durationSec > 0 ? createdAt + durationSec * 1000 : undefined;

    const meta: PublicGiveawayMeta = {
      id,
      channelId: user.id,
      channelLogin: user.login,
      keywords,
      anyMessage,
      winnersCount,
      status: 'active',
      createdAt,
      ...(endsAt && { endsAt }),
      ownerToken,
    };

    const client = this.redis.getClient();
    const channelMember = `${user.login}${PUBG_MEMBER_SEP}${user.id}`;
    await client
      .multi()
      .set(PUBG_KEYS.meta(id), JSON.stringify(meta), 'EX', PUBG_TTL_SEC)
      .sadd(PUBG_KEYS.active, id)
      .expire(PUBG_KEYS.active, PUBG_TTL_SEC)
      .sadd(PUBG_KEYS.login(user.login), id)
      .expire(PUBG_KEYS.login(user.login), PUBG_TTL_SEC)
      .sadd(PUBG_KEYS.channels, channelMember)
      .expire(PUBG_KEYS.channels, PUBG_TTL_SEC)
      .exec();

    // Уведомляем все инстансы: runtime (процессор) и IRC (join канала).
    await this.redis.publish(
      PUBG_REDIS_CHANNELS.events,
      JSON.stringify({
        event: 'pubg-started',
        id,
        channelLogin: user.login,
        channelId: user.id,
        meta: {
          id,
          channelId: user.id,
          channelLogin: user.login,
          keywords,
          anyMessage,
          winnersCount,
        },
      }),
    );

    if (endsAt) this.scheduleAutoStop(id, endsAt - Date.now());

    this.logger.log(`Public giveaway ${id} started for #${user.login} (keywords: ${keywords.join(', ')})`);
    return { id, ownerToken, channelId: user.id, channelLogin: user.login, keywords, anyMessage, winnersCount, endsAt };
  }

  async getPublic(id: string): Promise<PublicGiveawayView> {
    let meta = await this.getMeta(id);
    if (meta.status === 'active' && meta.endsAt && meta.endsAt <= Date.now()) {
      await this.endGiveaway(meta);
      meta = await this.getMeta(id);
    }
    const count = await this.redis.scard(PUBG_KEYS.names(id));
    const { ownerToken: _ownerToken, ...rest } = meta;
    void _ownerToken;
    return { ...rest, count };
  }

  async draw(
    id: string,
    ownerToken: string,
    count?: number,
  ): Promise<PublicGiveawayDrawState> {
    const meta = await this.getMeta(id);
    this.assertOwner(meta, ownerToken);

    const n = Math.min(PUBG_MAX_WINNERS, Math.max(1, count ?? meta.winnersCount));
    const members = await this.redis.srandmemberCount(PUBG_KEYS.names(id), n);
    if (members.length === 0) {
      throw new BadRequestException('Нет участников для розыгрыша');
    }

    const winners = members.map((m) => this.parseMember(m));
    await this.redis.srem(PUBG_KEYS.names(id), ...members);

    const drawState: PublicGiveawayDrawState = {
      winners,
      wonAt: Date.now(),
      responseMessage: null,
      respondedAt: null,
    };
    await this.redis.set(PUBG_KEYS.draw(id), JSON.stringify(drawState), PUBG_TTL_SEC);
    await this.redis.sadd(PUBG_KEYS.awaiting, id);
    await this.redis.expire(PUBG_KEYS.awaiting, PUBG_TTL_SEC);

    await this.redis.publish(
      PUBG_REDIS_CHANNELS.events,
      JSON.stringify({
        event: 'pubg-winner-selected',
        id,
        channelId: meta.channelId,
        twitchUserIds: winners.map((w) => w.twitchUserId).filter(Boolean),
      }),
    );

    await this.redis.publish(
      PUBG_REDIS_CHANNELS.ws,
      JSON.stringify({ event: 'pubg-winner', id, payload: drawState }),
    );
    await this.redis.publish(
      PUBG_REDIS_CHANNELS.ws,
      JSON.stringify({ event: 'pubg-draw-state', id, payload: drawState }),
    );
    return drawState;
  }

  async getDrawState(id: string): Promise<PublicGiveawayDrawState | null> {
    const raw = await this.redis.get(PUBG_KEYS.draw(id));
    if (!raw) return null;
    return JSON.parse(raw) as PublicGiveawayDrawState;
  }

  /** Ответ победителя из чата Twitch — дописывает строки в формате "HH:mm:ss nickname: сообщение". */
  async appendWinnerChatResponse(id: string, event: ChatMessageEvent): Promise<boolean> {
    const trimmed = event.message.trim();
    if (!trimmed) return false;

    const raw = await this.redis.get(PUBG_KEYS.draw(id));
    if (!raw) return false;
    const state = JSON.parse(raw) as PublicGiveawayDrawState;
    const isWinner = state.winners.some((w) => w.twitchUserId === event.userId);
    if (!isWinner) return false;

    const t = event.timestamp ? new Date(event.timestamp) : new Date();
    const timeStr = [t.getHours(), t.getMinutes(), t.getSeconds()]
      .map((n) => n.toString().padStart(2, '0'))
      .join(':');
    const line = `${timeStr} ${event.username}: ${trimmed}`;
    const nextMessage = state.responseMessage ? `${state.responseMessage}\n${line}` : line;
    if (nextMessage.length > PUBG_MAX_RESPONSE_LEN) return false;

    const next: PublicGiveawayDrawState = {
      ...state,
      responseMessage: nextMessage,
      respondedAt: t.getTime(),
    };
    await this.redis.set(PUBG_KEYS.draw(id), JSON.stringify(next), PUBG_TTL_SEC);
    await this.redis.publish(
      PUBG_REDIS_CHANNELS.ws,
      JSON.stringify({ event: 'pubg-draw-state', id, payload: next }),
    );
    return true;
  }

  async stop(id: string, ownerToken: string): Promise<{ ok: true }> {
    const meta = await this.getMeta(id);
    this.assertOwner(meta, ownerToken);
    await this.endGiveaway(meta);
    return { ok: true };
  }

  // ── internal ─────────────────────────────────────────────────────────────

  private async getMeta(id: string): Promise<PublicGiveawayMeta> {
    if (!id || id.length > 64) throw new BadRequestException('Invalid id');
    const raw = await this.redis.get(PUBG_KEYS.meta(id));
    if (!raw) throw new NotFoundException('Розыгрыш не найден или истёк');
    return JSON.parse(raw) as PublicGiveawayMeta;
  }

  private assertOwner(meta: PublicGiveawayMeta, ownerToken: string): void {
    const a = Buffer.from(meta.ownerToken);
    const b = Buffer.from(ownerToken || '');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new ForbiddenException('Неверный токен управления');
    }
  }

  /** Завершение набора: гасит таймер, чистит индексы, уведомляет runtime/IRC/WS. */
  private async endGiveaway(meta: PublicGiveawayMeta): Promise<void> {
    const id = meta.id;
    const timer = this.endTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.endTimers.delete(id);
    }

    if (meta.status === 'active') {
      meta.status = 'ended';
      // Сохраняем мету (ники остаются в pubg:names до их TTL — можно разыграть после стопа).
      await this.redis.set(PUBG_KEYS.meta(id), JSON.stringify(meta), PUBG_TTL_SEC);
    }

    await this.redis.srem(PUBG_KEYS.active, id);
    await this.redis.srem(PUBG_KEYS.login(meta.channelLogin), id);
    const loginHasMore = (await this.redis.scard(PUBG_KEYS.login(meta.channelLogin))) > 0;
    if (!loginHasMore) {
      await this.redis.srem(PUBG_KEYS.channels, `${meta.channelLogin}${PUBG_MEMBER_SEP}${meta.channelId}`);
    }

    await this.redis.publish(
      PUBG_REDIS_CHANNELS.events,
      JSON.stringify({
        event: 'pubg-ended',
        id,
        channelLogin: meta.channelLogin,
        channelId: meta.channelId,
        loginHasMore,
      }),
    );
    // Дублируем в WS-канал, чтобы зрители получили «розыгрыш остановлен».
    await this.redis.publish(
      PUBG_REDIS_CHANNELS.ws,
      JSON.stringify({ event: 'pubg-ended', id, payload: { id } }),
    );
    this.logger.log(`Public giveaway ${id} ended (#${meta.channelLogin})`);
  }

  private scheduleAutoStop(id: string, delayMs: number): void {
    if (delayMs <= 0) return;
    const existing = this.endTimers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.endTimers.delete(id);
      void this.getMeta(id)
        .then((meta) => this.endGiveaway(meta))
        .catch((err: unknown) =>
          this.logger.warn(`auto-stop ${id}: ${err instanceof Error ? err.message : String(err)}`),
        );
    }, delayMs);
    this.endTimers.set(id, timer);
  }

  private normalizeKeywords(keyword: string): string[] {
    const kw = (keyword ?? '').trim().toLowerCase();
    return kw ? [kw] : [];
  }

  private parseMember(member: string): PublicGiveawayWinner {
    const sep = member.indexOf(PUBG_MEMBER_SEP);
    if (sep === -1) return { twitchUserId: '', username: member };
    return { twitchUserId: member.slice(0, sep), username: member.slice(sep + 1) };
  }
}
