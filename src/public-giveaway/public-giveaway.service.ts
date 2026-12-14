import { LockBusyError, withRedisLock, type LockRedisClient } from '../common/redis-lock.js';
import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { RedisService } from '../redis/redis.service.js';
import { PublicService } from '../public/public.service.js';
import { CreatePublicGiveawayDto } from './dto/public-giveaway.dto.js';
import { PublicGiveawayAntiSpamService } from './public-giveaway-anti-spam.service.js';
import { PromService } from '../metrics/prom.service.js';
import { FairnessService } from '../fairness/fairness.service.js';
import {
  PUBG_KEYS,
  PUBG_MAX_WINNERS,
  PUBG_MAX_ACTIVE_PER_CHANNEL,
  PUBG_MEMBER_SEP,
  PUBG_REDIS_CHANNELS,
  PUBG_MAX_RESPONSE_LEN,
  PUBG_TTL_SEC,
  PUBG_DRAW_SAMPLE,
  type PublicGiveawayMeta,
  type PublicGiveawayView,
  type PublicGiveawayWinner,
  type PublicGiveawayDrawState,
  type PublicGiveawayFairnessRollBrief,
} from './public-giveaway.constants.js';
import type { ChatMessageEvent } from '../twitch-chat/chat-message-event.types.js';

@Injectable()
export class PublicGiveawayService implements OnModuleDestroy {
  private readonly logger = new Logger(PublicGiveawayService.name);
  private readonly endTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly redis: RedisService,
    private readonly publicService: PublicService,
    private readonly antiSpam: PublicGiveawayAntiSpamService,
    private readonly prom: PromService,
    @Optional() private readonly fairnessService?: FairnessService,
  ) {}

  onModuleDestroy(): void {
    for (const t of this.endTimers.values()) clearTimeout(t);
    this.endTimers.clear();
  }

  async create(
    dto: CreatePublicGiveawayDto,
    clientIp = 'unknown',
  ): Promise<{
    id: string;
    ownerToken: string;
    channelId: string;
    channelLogin: string;
    keywords: string[];
    anyMessage: boolean;
    winnersCount: number;
    endsAt?: number;
    serverSeedHash?: string;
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

    let serverSeed: string | undefined;
    let serverSeedHash: string | undefined;
    if (this.fairnessService) {
      const seedPair = await this.fairnessService.createPublicDrawSession({
        giveawayId: id,
        channelId: user.id,
        channelLogin: user.login,
        channelDisplayName: user.display_name,
        channelAvatar: user.profile_image_url,
        anyMessage,
        keywords,
        winnersCount,
        createdAt,
      });
      serverSeed = seedPair.serverSeed;
      serverSeedHash = seedPair.serverSeedHash;
    }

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
      ...(serverSeed ? { serverSeed } : {}),
      ...(serverSeedHash ? { serverSeedHash } : {}),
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

    this.logger.log(
      `Public giveaway ${id} started for #${user.login} (keywords: ${keywords.join(', ')})`,
    );
    return {
      id,
      ownerToken,
      channelId: user.id,
      channelLogin: user.login,
      keywords,
      anyMessage,
      winnersCount,
      endsAt,
      ...(serverSeedHash ? { serverSeedHash } : {}),
    };
  }

  async getPublic(id: string): Promise<PublicGiveawayView> {
    let meta = await this.getMeta(id);
    if (meta.status === 'active' && meta.endsAt && meta.endsAt <= Date.now()) {
      await this.endGiveaway(meta);
      meta = await this.getMeta(id);
    }
    const count = await this.redis.scard(PUBG_KEYS.names(id));
    const rawStats = await this.redis.getClient().hgetall(PUBG_KEYS.stats(id));
    const stats = {
      messages: parseInt(rawStats?.messages || '0', 10),
      duplicates: parseInt(rawStats?.duplicates || '0', 10),
    };
    const { ownerToken: _ownerToken, serverSeed: _serverSeed, ...rest } = meta;
    void _ownerToken;
    void _serverSeed;
    return { ...rest, count, stats };
  }

  async draw(
    id: string,
    ownerToken: string,
    count?: number,
    isReroll = false,
  ): Promise<PublicGiveawayDrawState & { sample?: string[] }> {
    const meta = await this.getMeta(id);
    this.assertOwner(meta, ownerToken);
    // Двойной клик или две вкладки раньше давали два параллельных броска по одному пулу — два победителя
    const client = this.redis.getClient?.() as unknown as Partial<LockRedisClient> | undefined;
    if (client && typeof client.eval === 'function' && typeof client.set === 'function') {
      try {
        return await withRedisLock(client as LockRedisClient, `lock:pubg-draw:${id}`, 60, () =>
          this.drawLocked(id, meta, count, isReroll),
        );
      } catch (err) {
        if (err instanceof LockBusyError)
          throw new ConflictException('Розыгрыш уже идёт — подождите пару секунд');
        throw err;
      }
    }
    return this.drawLocked(id, meta, count, isReroll);
  }

  private async drawLocked(
    id: string,
    meta: PublicGiveawayMeta,
    count: number | undefined,
    isReroll: boolean,
  ): Promise<PublicGiveawayDrawState & { sample?: string[] }> {
    const n = Math.min(PUBG_MAX_WINNERS, Math.max(1, count ?? meta.winnersCount));
    let winners: PublicGiveawayWinner[] = [];
    let fairnessBlock: PublicGiveawayDrawState['fairness'] | undefined;

    if (this.fairnessService && meta.serverSeed && typeof this.redis.smembers === 'function') {
      const allMembers = await this.redis.smembers(PUBG_KEYS.names(id));
      const startedAt = new Date(meta.createdAt);
      const joinedAt = await this.redis
        .getClient()
        .hgetall(PUBG_KEYS.joined(id))
        .catch(() => ({}) as Record<string, string>);
      const parsedCandidates = allMembers.map((m) => {
        const parsed = this.parseMember(m);
        const userId = parsed.twitchUserId || parsed.username.toLowerCase();
        const ms = Number(joinedAt[userId]);
        return {
          twitchUserId: userId,
          twitchUsername: parsed.username,
          entryWeight: 1,
          entryTimestamp: Number.isFinite(ms) && ms > 0 ? new Date(ms) : startedAt,
        };
      });

      if (parsedCandidates.length > 0) {
        await this.fairnessService.syncPublicPoolEntries(id, parsedCandidates);
      }
      if (isReroll) {
        await this.fairnessService.markPublicRollsRerolled(id, n);
      }

      let currentPool = await this.fairnessService.getRemainingFrozenPool(id);
      if (currentPool.length === 0 && parsedCandidates.length > 0) {
        const snap = await this.fairnessService.syncPublicPoolEntries(id, parsedCandidates);
        currentPool = snap.entries;
      }
      if (currentPool.length === 0) {
        throw new BadRequestException('Нет участников для розыгрыша');
      }

      const targetSlots = Math.min(n, currentPool.length);
      const rollBriefs: PublicGiveawayFairnessRollBrief[] = [];
      const pickedMembersToRem: string[] = [];

      for (let slot = 0; slot < targetSlots; slot++) {
        const isLastSlot = slot === targetSlots - 1;
        const roll = await this.fairnessService.executeAndRecordRoll({
          giveawayId: id,
          serverSeed: meta.serverSeed,
          poolCandidates: currentPool,
          outcome: 'WON',
          revealSeed: isLastSlot,
        });

        winners.push({
          twitchUserId: roll.picked.twitchUserId,
          username: roll.picked.twitchUsername,
        });
        rollBriefs.push({
          rollIndex: roll.rollIndex,
          winningTicket: roll.rollView.winningTicket,
          totalTickets: roll.rollView.totalTickets,
          winnerUsername: roll.picked.twitchUsername,
        });

        currentPool = currentPool.filter((c) => c.twitchUserId !== roll.picked.twitchUserId);
        for (const rawMember of allMembers) {
          const pm = this.parseMember(rawMember);
          const pmId = pm.twitchUserId || pm.username.toLowerCase();
          if (pmId === roll.picked.twitchUserId) {
            pickedMembersToRem.push(rawMember);
          }
        }
      }

      if (pickedMembersToRem.length > 0) {
        await this.redis.srem(PUBG_KEYS.names(id), ...pickedMembersToRem);
      }

      fairnessBlock = {
        giveawayId: id,
        serverSeedHash: meta.serverSeedHash ?? '',
        serverSeed: meta.serverSeed,
        rolls: rollBriefs,
      };
    } else {
      const members = await this.redis.srandmemberCount(PUBG_KEYS.names(id), n);
      if (members.length === 0) {
        throw new BadRequestException('Нет участников для розыгрыша');
      }
      winners = members.map((m) => this.parseMember(m));
      await this.redis.srem(PUBG_KEYS.names(id), ...members);
    }

    this.prom.incDraw();
    this.prom.incWinners(winners.length);

    const rawStats = await this.redis.getClient().hgetall(PUBG_KEYS.stats(id));
    const stats = {
      messages: parseInt(rawStats?.messages || '0', 10),
      duplicates: parseInt(rawStats?.duplicates || '0', 10),
    };

    const drawState: PublicGiveawayDrawState = {
      winners,
      wonAt: Date.now(),
      responseMessage: null,
      respondedAt: null,
      stats,
      ...(fairnessBlock ? { fairness: fairnessBlock } : {}),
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
        channelLogin: meta.channelLogin,
        twitchUserIds: [
          ...winners.map((w) => w.twitchUserId).filter(Boolean),
          ...winners.map((w) => w.username.toLowerCase()).filter(Boolean),
        ],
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

    // Для анимации у владельца (Plinko): несколько ников оставшихся участников. Только в ответе владельцу,
    // в сохранённое состояние и в сокет не попадает.
    const sample = await this.redis
      .srandmemberCount(PUBG_KEYS.names(id), PUBG_DRAW_SAMPLE)
      .then((rows) => rows.map((m) => this.parseMember(m).username).filter(Boolean))
      .catch(() => [] as string[]);
    return { ...drawState, sample };
  }

  async getDrawState(id: string): Promise<PublicGiveawayDrawState | null> {
    const raw = await this.redis.get(PUBG_KEYS.draw(id));
    if (!raw) return null;
    return JSON.parse(raw) as PublicGiveawayDrawState;
  }

  async appendWinnerChatResponse(id: string, event: ChatMessageEvent): Promise<boolean> {
    const trimmed = event.message.trim();
    if (!trimmed) return false;

    const raw = await this.redis.get(PUBG_KEYS.draw(id));
    if (!raw) return false;
    const state = JSON.parse(raw) as PublicGiveawayDrawState;
    const winner = state.winners.find(
      (w) =>
        (w.twitchUserId && w.twitchUserId === event.userId) ||
        (w.username && event.username && w.username.toLowerCase() === event.username.toLowerCase()),
    );
    if (!winner) return false;

    const t = event.timestamp ? new Date(event.timestamp) : new Date();
    // Ответ — только то, что написано после победы: старые сообщения из очереди чата не считаем
    if (t.getTime() < state.wonAt) return false;
    const key = winner.twitchUserId || winner.username.toLowerCase();
    const timeStr = [t.getHours(), t.getMinutes(), t.getSeconds()]
      .map((n) => n.toString().padStart(2, '0'))
      .join(':');
    const line = `${timeStr} ${event.username}: ${trimmed}`;
    const nextMessage = state.responseMessage ? `${state.responseMessage}\n${line}` : line;
    if (nextMessage.length > PUBG_MAX_RESPONSE_LEN) return false;

    const prev = state.responses?.[key];
    const next: PublicGiveawayDrawState = {
      ...state,
      responseMessage: nextMessage,
      respondedAt: state.respondedAt ?? t.getTime(),
      responses: {
        ...(state.responses ?? {}),
        [key]: {
          message: prev ? `${prev.message}\n${line}` : line,
          respondedAt: prev?.respondedAt ?? t.getTime(),
        },
      },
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

  /** Завершение набора: гасит таймер, чистит индексы, уведомляет runtime/IRC/WS и раскрывает serverSeed. */
  private async endGiveaway(meta: PublicGiveawayMeta): Promise<void> {
    const id = meta.id;
    const timer = this.endTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.endTimers.delete(id);
    }

    if (this.fairnessService && typeof this.redis.smembers === 'function') {
      const remainingMembers = await this.redis.smembers(PUBG_KEYS.names(id)).catch(() => []);
      await this.fairnessService.finalizePublicDrawSession(id, remainingMembers);
    }

    if (meta.status === 'active') {
      meta.status = 'ended';
      await this.redis.set(PUBG_KEYS.meta(id), JSON.stringify(meta), PUBG_TTL_SEC);
    }

    await this.redis.srem(PUBG_KEYS.active, id);
    await this.redis.srem(PUBG_KEYS.login(meta.channelLogin), id);
    const loginHasMore = (await this.redis.scard(PUBG_KEYS.login(meta.channelLogin))) > 0;
    if (!loginHasMore) {
      await this.redis.srem(
        PUBG_KEYS.channels,
        `${meta.channelLogin}${PUBG_MEMBER_SEP}${meta.channelId}`,
      );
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
    await this.redis.publish(
      PUBG_REDIS_CHANNELS.ws,
      JSON.stringify({ event: 'pubg-ended', id, payload: { id } }),
    );

    const rawStats = await this.redis.getClient().hgetall(PUBG_KEYS.stats(id));
    const messages = parseInt(rawStats?.messages || '0', 10);
    const duplicates = parseInt(rawStats?.duplicates || '0', 10);

    this.prom.observeGiveawayEndStats(meta.channelLogin, messages, duplicates);
    this.logger.log(
      `Public giveaway ${id} ended (#${meta.channelLogin}). Stats: messages=${messages}, duplicates=${duplicates}`,
    );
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
