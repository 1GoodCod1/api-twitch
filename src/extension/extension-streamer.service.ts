import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  Logger,
  Optional,
} from '@nestjs/common';
import { FairnessService } from '../fairness/fairness.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { GiveawayStatus, GiveawayType } from '@prisma/client';
import { ExtensionPubSubService } from './extension-pubsub.service.js';
import { ExtensionViewerService } from './extension-viewer.service.js';
import { SelectWinnerUseCase } from '../giveaway-winners/select-winner.use-case.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { WinnersService } from '../winners/winners.service.js';
import { RedisService } from '../redis/redis.service.js';
import { NotesService } from '../notes/notes.service.js';
import { GiveawaysService } from '../giveaways/giveaways.service.js';
import type { ActiveGiveawayDto } from './dto/viewer-state.dto.js';

export interface WinnerDetails {
  winnerId?: string;
  twitchUserId: string;
  twitchUsername: string;
  profileImageUrl: string | null;
  accountAgeDays: number | null;
  followerDays: number | null;
  isSubscriber: boolean | null;
  wonAt?: string | null;
  responseTimeout?: string | null;
  respondedAt?: string | null;
  responseMessage?: string | null;
}

@Injectable()
export class ExtensionStreamerService {
  private readonly logger = new Logger(ExtensionStreamerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pubsub: ExtensionPubSubService,
    private readonly viewerService: ExtensionViewerService,
    private readonly selectWinnerUseCase: SelectWinnerUseCase,
    private readonly twitch: TwitchService,
    private readonly crypto: CryptoService,
    private readonly winners: WinnersService,
    private readonly redis: RedisService,
    private readonly giveaways: GiveawaysService,
    private readonly notes: NotesService,
    @Optional() private readonly fairnessService?: FairnessService,
  ) {}

  private _activeGiveawayCacheKey(streamerId: string) {
    return `ext:agiveaway:${streamerId}`;
  }

  /** Invalidates the active-giveaway DTO cache — call after any mutation (start/stop/roll/reroll). */
  invalidateActiveGiveawayCache(streamerId: string): void {
    void this.redis.del(this._activeGiveawayCacheKey(streamerId));
  }

  async getActiveGiveaway(streamerId: string): Promise<ActiveGiveawayDto | null> {
    const cacheKey = this._activeGiveawayCacheKey(streamerId);
    const ACTIVE_GIVEAWAY_CACHE_TTL = 4;

    const cached = await this.redis.get(cacheKey);
    if (cached) {
      try {
        const dto = JSON.parse(cached) as ActiveGiveawayDto;
        if (dto.id) {
          const liveCount = await this.redis.get(`giveaway:count:eligible:${dto.id}`);
          if (liveCount !== null) dto.participantsCount = Number(liveCount);
        }
        return dto;
      } catch {
        /* fallthrough to DB */
      }
    }

    const streamer = await this.prisma.streamer.findUnique({
      where: { id: streamerId },
      select: { twitchChannelId: true },
    });
    const channelId = streamer?.twitchChannelId ?? '';

    const g = await this.prisma.giveaway.findFirst({
      where: { streamerId, status: { in: [GiveawayStatus.ACTIVE, GiveawayStatus.ENDED] } },
      orderBy: { startedAt: 'desc' },
    });
    if (!g) return null;

    const redisCount = await this.redis.get(`giveaway:count:eligible:${g.id}`);
    const participantsCount =
      redisCount !== null
        ? Number(redisCount)
        : await this.prisma.participant.count({ where: { giveawayId: g.id, isEligible: true } });

    const dto = this.toDto(g, participantsCount, g.status);

    const winnerRows = await this.prisma.winner.findMany({
      where: { giveawayId: g.id, status: 'WON' },
      orderBy: { createdAt: 'asc' },
    });
    if (winnerRows.length > 0) {
      dto.currentWinners = await Promise.all(
        winnerRows.map((row) =>
          this.enrichWinner(streamerId, channelId, row.twitchUserId, row.twitchUsername, {
            prismaWinnerId: row.id,
            wonAt: row.wonAt,
            responseTimeout: row.responseTimeout,
            respondedAt: row.respondedAt,
            responseMessage: row.responseMessage,
          }),
        ),
      );
      dto.currentWinner = dto.currentWinners[0] ?? null;
    }

    void this.redis.set(cacheKey, JSON.stringify(dto), ACTIVE_GIVEAWAY_CACHE_TTL);
    return dto;
  }

  async startGiveaway(
    streamerId: string,
    channelId: string,
    opts: {
      title: string;
      durationSeconds: number;
      description?: string;
      winnersCount?: number;
      type?: GiveawayType;
      entryMode?: 'keyword' | 'any_message';
      keyword?: string;
      subOnly?: boolean;
      excludeVip?: boolean;
      excludeMod?: boolean;
      followWithinDays?: number;
      accountAgeDaysMin?: number;
      messagesMin?: number;
    },
  ): Promise<ActiveGiveawayDto> {
    const previousActive = await this.prisma.giveaway.findMany({
      where: { streamerId, status: GiveawayStatus.ACTIVE },
      select: { id: true },
    });
    for (const p of previousActive) {
      this.giveaways.cancelScheduledEnd(p.id);
      await this.fairnessService?.finalizeStreamerSession(p.id, 'CANCELLED').catch(() => {});
    }

    await this.prisma.giveaway.updateMany({
      where: { streamerId, status: GiveawayStatus.ACTIVE },
      data: { status: GiveawayStatus.CANCELLED, endedAt: new Date() },
    });

    const startedAt = new Date();
    const durationMinutes =
      opts.durationSeconds > 0 ? Math.max(1, Math.ceil(opts.durationSeconds / 60)) : 0;
    const endedAt =
      durationMinutes > 0
        ? (() => {
            const t = new Date(startedAt);
            t.setMinutes(t.getMinutes() + durationMinutes);
            return t;
          })()
        : null;

    const winnersCount = Math.min(3, Math.max(1, opts.winnersCount ?? 1));
    const entryMode = opts.entryMode ?? 'keyword';
    const keyword = (opts.keyword ?? '!join').trim() || '!join';

    const hasRules = !!(
      opts.subOnly ||
      opts.excludeVip ||
      opts.excludeMod ||
      (opts.followWithinDays && opts.followWithinDays > 0) ||
      (opts.accountAgeDaysMin && opts.accountAgeDaysMin > 0) ||
      (opts.messagesMin && opts.messagesMin > 0)
    );

    const g = await this.prisma.giveaway.create({
      data: {
        streamerId,
        title: opts.title,
        description: opts.description,
        type: opts.type ?? GiveawayType.CHAT,
        duration: durationMinutes,
        winnersCount,
        status: GiveawayStatus.ACTIVE,
        startedAt,
        ...(endedAt ? { endedAt } : {}),
        settings: { entryMode, keyword },
        ...(hasRules && {
          rules: {
            create: {
              streamerId,
              subOnly: opts.subOnly ?? false,
              excludeVip: opts.excludeVip ?? false,
              excludeMod: opts.excludeMod ?? false,
              followWithinDays: opts.followWithinDays ?? null,
              accountAgeDaysMin: opts.accountAgeDaysMin ?? null,
              messagesMin: opts.messagesMin ?? null,
            },
          },
        }),
      },
    });

    await this.fairnessService?.ensureStreamerSession(g.id).catch(() => {});
    const dto = this.toDto(g, 0, GiveawayStatus.ACTIVE);
    this.viewerService.invalidateGiveawayCache(channelId);
    this.invalidateActiveGiveawayCache(streamerId);
    this.pubsub.broadcast(channelId, {
      type: 'giveaway_started',
      giveaway: dto,
      joinCommand: keyword,
      entryMode,
    });

    const streamer = await this.prisma.streamer.findUnique({ where: { id: streamerId } });
    if (streamer) {
      await this.redis.publish(
        'giveaway:events',
        JSON.stringify({
          event: 'giveaway-started',
          giveawayId: g.id,
          streamerId,
          channelId: streamer.twitchChannelId,
          channelLogin: streamer.twitchUsername?.toLowerCase() ?? '',
        }),
      );
    }

    if (endedAt) {
      this.giveaways.registerScheduledEnd(g.id, streamerId, endedAt);
    }

    return dto;
  }

  async extendGiveaway(
    streamerId: string,
    giveawayId: string,
    additionalMinutes: number,
  ): Promise<ActiveGiveawayDto | null> {
    await this.giveaways.extend(giveawayId, streamerId, { additionalMinutes });
    return this.getActiveGiveaway(streamerId);
  }

  async stopGiveaway(streamerId: string, channelId: string, giveawayId: string): Promise<void> {
    const g = await this.prisma.giveaway.findUnique({ where: { id: giveawayId } });
    if (!g || g.streamerId !== streamerId) throw new NotFoundException('Giveaway not found');
    if (g.status !== GiveawayStatus.ACTIVE && g.status !== GiveawayStatus.ENDED) {
      throw new ForbiddenException('Giveaway is already closed');
    }

    this.giveaways.cancelScheduledEnd(giveawayId);
    this.viewerService.invalidateGiveawayCache(channelId);
    this.invalidateActiveGiveawayCache(streamerId);

    await this.prisma.giveaway.update({
      where: { id: giveawayId },
      data: { status: GiveawayStatus.CANCELLED, endedAt: new Date() },
    });

    await this.fairnessService?.finalizeStreamerSession(giveawayId, 'CANCELLED').catch(() => {});
    this.pubsub.broadcast(channelId, { type: 'giveaway_cancelled' });
    await this.redis.publish(
      'giveaway:events',
      JSON.stringify({ event: 'giveaway-ended', giveawayId, channelId }),
    );
  }

  async rollWinner(streamerId: string, channelId: string, giveawayId: string): Promise<void> {
    const g = await this.prisma.giveaway.findUnique({ where: { id: giveawayId } });
    if (!g || g.streamerId !== streamerId) throw new NotFoundException('Giveaway not found');

    const target = Math.max(1, Math.min(3, g.winnersCount ?? 1));
    const wonCount = await this.prisma.winner.count({
      where: { giveawayId, status: 'WON' },
    });
    const need = Math.max(0, target - wonCount);
    if (need === 0) {
      return;
    }

    for (let i = 0; i < need; i++) {
      await this.selectWinnerUseCase.run(giveawayId);
    }

    const rows = await this.prisma.winner.findMany({
      where: { giveawayId, status: 'WON' },
      orderBy: { createdAt: 'asc' },
    });

    if (rows.length === 0) return;

    const enriched = await Promise.all(
      rows.map((row) =>
        this.enrichWinner(streamerId, channelId, row.twitchUserId, row.twitchUsername, {
          prismaWinnerId: row.id,
          wonAt: row.wonAt,
          responseTimeout: row.responseTimeout,
          respondedAt: row.respondedAt,
          responseMessage: row.responseMessage,
        }),
      ),
    );

    this.invalidateActiveGiveawayCache(streamerId);
    this.pubsub.broadcast(channelId, {
      type: 'giveaway_winners_drawn',
      winners: enriched.map((e) => ({
        twitchUserId: e.twitchUserId,
        displayName: e.twitchUsername,
        wonAt: e.wonAt ?? undefined,
        responseDeadline: e.responseTimeout ?? undefined,
      })),
    });
  }

  /** Реролл одного слота по Prisma Winner.id — новый участник не совпадёт с остальными WON (use-case исключает их). */
  async rerollWinnerSlot(
    streamerId: string,
    channelId: string,
    giveawayId: string,
    slotWinnerId: string,
  ): Promise<void> {
    const g = await this.prisma.giveaway.findUnique({ where: { id: giveawayId } });
    if (!g || g.streamerId !== streamerId) throw new NotFoundException('Giveaway not found');

    const slot = await this.prisma.winner.findFirst({
      where: { id: slotWinnerId, giveawayId, status: 'WON' },
    });
    if (!slot) throw new NotFoundException('Winner slot not found');

    const removedTwitchUserId = slot.twitchUserId;

    await this.winners.reroll(slotWinnerId, streamerId);

    if (g.status === GiveawayStatus.ENDED) {
      await this.prisma.giveaway.update({
        where: { id: giveawayId },
        data: { status: GiveawayStatus.ACTIVE, endedAt: null },
      });
    }

    await this.selectWinnerUseCase.run(giveawayId);

    const newRow = await this.prisma.winner.findFirst({
      where: { giveawayId, status: 'WON' },
      orderBy: { createdAt: 'desc' },
    });

    if (!newRow) return;

    const newDetails = await this.enrichWinner(
      streamerId,
      channelId,
      newRow.twitchUserId,
      newRow.twitchUsername,
      {
        prismaWinnerId: newRow.id,
        wonAt: newRow.wonAt,
        responseTimeout: newRow.responseTimeout,
        respondedAt: newRow.respondedAt,
        responseMessage: newRow.responseMessage,
      },
    );

    this.invalidateActiveGiveawayCache(streamerId);
    this.pubsub.broadcast(channelId, {
      type: 'winner_rerolled',
      removedTwitchUserId,
      newWinnerId: newDetails.twitchUserId,
      newWinnerDisplayName: newDetails.twitchUsername,
      newWinnerWonAt: newDetails.wonAt ?? undefined,
      newWinnerResponseDeadline: newDetails.responseTimeout ?? undefined,
    });
  }

  async listWinnerNotes(streamerId: string, winnerId: string) {
    const w = await this.prisma.winner.findFirst({
      where: { id: winnerId, streamerId },
    });
    if (!w) throw new NotFoundException('Winner not found');
    return this.notes.findByWinner(streamerId, winnerId);
  }

  async createWinnerNote(streamerId: string, winnerId: string, note: string) {
    const w = await this.prisma.winner.findFirst({
      where: { id: winnerId, streamerId },
    });
    if (!w) throw new NotFoundException('Winner not found');
    return this.notes.create(streamerId, { winnerId, note });
  }

  private static readonly ENRICH_TTL_SEC = 5 * 60;
  /** Tracks twitchUserIds with an in-flight background enrichment fetch — prevents duplicate Helix calls. */
  private readonly enrichInFlight = new Set<string>();

  private async enrichWinner(
    streamerId: string,
    channelId: string,
    twitchUserId: string,
    twitchUsername: string,
    meta?: {
      prismaWinnerId?: string;
      wonAt?: Date | null;
      responseTimeout?: Date | null;
      respondedAt?: Date | null;
      responseMessage?: string | null;
    },
  ): Promise<WinnerDetails> {
    const redisCacheKey = `ext:enrich:${channelId}:${twitchUserId}`;

    type StaticEnrich = {
      profileImageUrl: string | null;
      accountAgeDays: number | null;
      followerDays: number | null;
      isSubscriber: boolean | null;
    };
    const EMPTY: StaticEnrich = {
      profileImageUrl: null,
      accountAgeDays: null,
      followerDays: null,
      isSubscriber: null,
    };

    let staticData: StaticEnrich = EMPTY;
    const raw = await this.redis.get(redisCacheKey);
    if (raw) {
      try {
        staticData = JSON.parse(raw) as StaticEnrich;
      } catch {
        /* keep EMPTY */
      }
    } else {
      // Cache miss → fire-and-forget background fetch; UI shows skeleton, next poll (≤5s) picks up the full data.
      // This keeps roll/reroll responses fast (no waiting on 3 Helix calls per winner).
      void this.backgroundFetchEnrichment(streamerId, channelId, twitchUserId, redisCacheKey);
    }

    return {
      ...(meta?.prismaWinnerId ? { winnerId: meta.prismaWinnerId } : {}),
      twitchUserId,
      twitchUsername,
      ...staticData,
      wonAt: meta?.wonAt?.toISOString() ?? null,
      responseTimeout: meta?.responseTimeout?.toISOString() ?? null,
      respondedAt: meta?.respondedAt?.toISOString() ?? null,
      responseMessage: meta?.responseMessage ?? null,
    };
  }

  private async backgroundFetchEnrichment(
    streamerId: string,
    channelId: string,
    twitchUserId: string,
    redisCacheKey: string,
  ): Promise<void> {
    const inFlightKey = `${channelId}:${twitchUserId}`;
    if (this.enrichInFlight.has(inFlightKey)) return;
    this.enrichInFlight.add(inFlightKey);
    try {
      const streamer = await this.prisma.streamer.findUnique({ where: { id: streamerId } });
      let accessToken = '';
      if (streamer?.accessToken) {
        try {
          accessToken = this.crypto.decrypt(streamer.accessToken);
        } catch (err) {
          this.logger.warn(`Could not decrypt streamer token: ${String(err)}`);
        }
      }
      if (!accessToken) return;

      const [helixUser, follow, sub] = await Promise.all([
        this.twitch.getUserById(twitchUserId, accessToken),
        this.twitch.getFollowStatus(twitchUserId, channelId, accessToken),
        this.twitch.getSubscriptionStatus(twitchUserId, channelId, accessToken),
      ]);

      let profileImageUrl: string | null = null;
      let accountAgeDays: number | null = null;
      let followerDays: number | null = null;
      if (helixUser) {
        profileImageUrl = helixUser.profile_image_url ?? null;
        if (helixUser.created_at) {
          accountAgeDays = Math.max(
            0,
            Math.floor((Date.now() - new Date(helixUser.created_at).getTime()) / 86_400_000),
          );
        }
      }
      if (follow?.followDate) {
        followerDays = Math.max(
          0,
          Math.floor((Date.now() - new Date(follow.followDate).getTime()) / 86_400_000),
        );
      }
      const data = { profileImageUrl, accountAgeDays, followerDays, isSubscriber: !!sub };
      await this.redis.set(
        redisCacheKey,
        JSON.stringify(data),
        ExtensionStreamerService.ENRICH_TTL_SEC,
      );
    } catch (err) {
      this.logger.warn(`backgroundFetchEnrichment failed for ${twitchUserId}: ${String(err)}`);
    } finally {
      this.enrichInFlight.delete(inFlightKey);
    }
  }

  private toDto(
    g: {
      id: string;
      title: string;
      duration: number;
      startedAt: Date | null;
      winnersCount?: number;
    },
    participantsCount: number,
    status: GiveawayStatus,
  ): ActiveGiveawayDto {
    const startedAt = g.startedAt ?? new Date();
    const durationSeconds = g.duration * 60;
    const endsAt =
      g.duration > 0 ? new Date(startedAt.getTime() + durationSeconds * 1000).toISOString() : '';

    return {
      id: g.id,
      title: g.title,
      participantsCount,
      durationSeconds,
      startedAt: startedAt.toISOString(),
      endsAt,
      status: status === GiveawayStatus.ENDED ? 'ENDED' : 'ACTIVE',
      winnersCount: g.winnersCount ?? 1,
    };
  }

  async getRecentWinnersForExtension(streamerId: string, limit: number) {
    const take = Math.min(50, Math.max(1, limit));
    const rows = await this.prisma.winner.findMany({
      where: { streamerId, status: 'WON' },
      orderBy: { createdAt: 'desc' },
      take,
      include: { giveaway: { select: { title: true } } },
    });
    return rows.map((w) => ({
      id: w.id,
      twitchUserId: w.twitchUserId,
      twitchUsername: w.twitchUsername,
      wonAt: w.wonAt.toISOString(),
      giveawayTitle: w.giveaway.title,
    }));
  }
}
