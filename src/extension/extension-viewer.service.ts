import { Injectable, Logger } from '@nestjs/common';
import { GiveawayStatus, WinnerStatus, type GiveawayRule } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { ExtensionPubSubService } from './extension-pubsub.service.js';
import { RulesEngineService } from '../rules-engine/rules-engine.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { RedisService } from '../redis/redis.service.js';
import type { ViewerGiveawayState } from './dto/viewer-state.dto.js';

const GIVEAWAY_CACHE_TTL = 30;
const USERNAME_CACHE_TTL = 3600;
/** Public channel state cached in Redis — shared across all viewer pods for the same channel.
 * Excludes per-user fields (isParticipating, isWinner). TTL short enough to stay fresh. */
const VIEWER_STATE_PUBLIC_TTL = 5; // seconds

@Injectable()
export class ExtensionViewerService {
  private readonly logger = new Logger(ExtensionViewerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pubsub: ExtensionPubSubService,
    private readonly rulesEngine: RulesEngineService,
    private readonly twitch: TwitchService,
    private readonly crypto: CryptoService,
    private readonly redis: RedisService,
  ) {}

  private getEntryMode(settings: Record<string, unknown>): 'keyword' | 'any_message' {
    return settings.entryMode === 'any_message' ? 'any_message' : 'keyword';
  }

  private _viewerStateCacheKey(channelId: string) {
    return `ext:vstate:${channelId}`;
  }

  /**
   * Returns the channel-level public state (no per-user fields).
   * Cached in Redis for VIEWER_STATE_PUBLIC_TTL seconds — shared across all pods
   * so 10k concurrent viewers on the same channel hit Redis, not Postgres.
   */
  private async _getPublicChannelState(channelId: string): Promise<{
    streamerFound: boolean;
    streamerId?: string;
    giveaway: null | {
      id: string;
      title: string;
      participantsCount: number;
      durationSeconds: number;
      startedAt: string;
      endsAt: string;
      status: 'ACTIVE' | 'ENDED';
      winnersCount: number;
    };
    winners: { userId: string; displayName: string }[];
    status: 'idle' | 'active' | 'ended';
    keyword: string;
    entryMode: 'keyword' | 'any_message';
    lastWinner: { userId: string; displayName: string } | null;
  }> {
    const cacheKey = this._viewerStateCacheKey(channelId);
    const raw = await this.redis.get(cacheKey);
    if (raw) {
      try {
        return JSON.parse(raw);
      } catch {
        /* fallthrough */
      }
    }

    const streamer = await this.prisma.streamer.findUnique({
      where: { twitchChannelId: channelId },
    });
    if (!streamer) {
      const result = {
        streamerFound: false,
        giveaway: null,
        winners: [],
        status: 'idle' as const,
        keyword: '!join',
        entryMode: 'keyword' as const,
        lastWinner: null,
      };
      await this.redis.set(cacheKey, JSON.stringify(result), VIEWER_STATE_PUBLIC_TTL);
      return result;
    }

    const sessionGiveaway = await this.prisma.giveaway.findFirst({
      where: {
        streamerId: streamer.id,
        status: { in: [GiveawayStatus.ACTIVE, GiveawayStatus.ENDED] },
      },
      orderBy: { startedAt: 'desc' },
    });

    if (!sessionGiveaway) {
      const lastWinnerRow = await this.prisma.winner.findFirst({
        where: { streamerId: streamer.id },
        orderBy: { createdAt: 'desc' },
      });
      const result = {
        streamerFound: true,
        streamerId: streamer.id,
        giveaway: null,
        winners: [],
        status: 'idle' as const,
        keyword: '!join',
        entryMode: 'keyword' as const,
        lastWinner: lastWinnerRow
          ? { userId: lastWinnerRow.twitchUserId, displayName: lastWinnerRow.twitchUsername }
          : null,
      };
      await this.redis.set(cacheKey, JSON.stringify(result), VIEWER_STATE_PUBLIC_TTL);
      return result;
    }

    const settings = (sessionGiveaway.settings as Record<string, unknown> | null) ?? {};
    const entryMode = this.getEntryMode(settings);
    const keyword =
      typeof settings.keyword === 'string' && settings.keyword.trim()
        ? settings.keyword.trim()
        : '!join';
    const durationSeconds = sessionGiveaway.duration * 60;
    const endsAt =
      sessionGiveaway.duration > 0 && sessionGiveaway.startedAt
        ? new Date(sessionGiveaway.startedAt.getTime() + durationSeconds * 1000).toISOString()
        : '';

    const [participantsCount, wonRows] = await Promise.all([
      (async () => {
        const redisCount = await this.redis.get(`giveaway:count:eligible:${sessionGiveaway.id}`);
        return redisCount !== null
          ? Number(redisCount)
          : this.prisma.participant.count({
              where: { giveawayId: sessionGiveaway.id, isEligible: true },
            });
      })(),
      this.prisma.winner.findMany({
        where: { giveawayId: sessionGiveaway.id, status: 'WON' },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    const giveaway = {
      id: sessionGiveaway.id,
      title: sessionGiveaway.title,
      participantsCount,
      durationSeconds,
      startedAt: sessionGiveaway.startedAt?.toISOString() ?? new Date().toISOString(),
      endsAt,
      status: (sessionGiveaway.status === GiveawayStatus.ENDED ? 'ENDED' : 'ACTIVE') as
        | 'ACTIVE'
        | 'ENDED',
      winnersCount: sessionGiveaway.winnersCount ?? 1,
    };

    if (wonRows.length > 0 && sessionGiveaway.status === GiveawayStatus.ENDED) {
      const result = {
        streamerFound: true,
        streamerId: streamer.id,
        giveaway,
        winners: wonRows.map((r) => ({ userId: r.twitchUserId, displayName: r.twitchUsername })),
        status: 'ended' as const,
        keyword,
        entryMode,
        lastWinner: null,
      };
      await this.redis.set(cacheKey, JSON.stringify(result), VIEWER_STATE_PUBLIC_TTL);
      return result;
    }

    if (sessionGiveaway.status === GiveawayStatus.ENDED) {
      const lastWinnerRow = await this.prisma.winner.findFirst({
        where: { streamerId: streamer.id },
        orderBy: { createdAt: 'desc' },
      });
      const result = {
        streamerFound: true,
        streamerId: streamer.id,
        giveaway: null,
        winners: [],
        status: 'idle' as const,
        keyword: '!join',
        entryMode: 'keyword' as const,
        lastWinner: lastWinnerRow
          ? { userId: lastWinnerRow.twitchUserId, displayName: lastWinnerRow.twitchUsername }
          : null,
      };
      await this.redis.set(cacheKey, JSON.stringify(result), VIEWER_STATE_PUBLIC_TTL);
      return result;
    }

    const result = {
      streamerFound: true,
      streamerId: streamer.id,
      giveaway,
      winners: wonRows.map((r) => ({ userId: r.twitchUserId, displayName: r.twitchUsername })),
      status: 'active' as const,
      keyword,
      entryMode,
      lastWinner: null,
    };
    await this.redis.set(cacheKey, JSON.stringify(result), VIEWER_STATE_PUBLIC_TTL);
    return result;
  }

  async getViewerState(channelId: string, userId: string | null): Promise<ViewerGiveawayState> {
    const pub = await this._getPublicChannelState(channelId);

    if (!pub.streamerFound) {
      return {
        status: 'idle',
        giveaway: null,
        isParticipating: false,
        winner: null,
        isWinner: false,
        wasRerolledFromGiveaway: false,
        joinCommand: '!join',
        entryMode: 'keyword',
      };
    }

    if (pub.status === 'idle') {
      return {
        status: 'idle',
        giveaway: null,
        isParticipating: false,
        winner: pub.lastWinner,
        isWinner: false,
        wasRerolledFromGiveaway: false,
        joinCommand: '!join',
        entryMode: 'keyword',
      };
    }

    if (pub.status === 'ended' && pub.winners.length > 0) {
      const giveawayId = pub.giveaway!.id;
      const myWin = userId
        ? pub.winners.find((w) => String(w.userId) === String(userId))
        : undefined;

      if (myWin) {
        const myRow = await this.prisma.winner.findFirst({
          where: { giveawayId, twitchUserId: userId! },
        });
        return {
          status: 'ended',
          giveaway: pub.giveaway,
          isParticipating: false,
          winner: pub.winners[0] ?? null,
          winners: pub.winners,
          isWinner: true,
          wasRerolledFromGiveaway: false,
          wonAt: myRow?.wonAt?.toISOString() ?? null,
          responseDeadline: myRow?.responseTimeout?.toISOString() ?? null,
          hasClaimed: !!(
            myRow?.respondedAt ||
            (myRow?.responseMessage && myRow.responseMessage.length > 0)
          ),
          joinCommand: pub.keyword,
          entryMode: pub.entryMode,
        };
      }

      // Check if this user was rerolled — only one extra query, only for users who aren't winners
      let wasRerolledFromGiveaway = false;
      if (userId) {
        const rerolledRow = await this.prisma.winner.findFirst({
          where: { giveawayId, twitchUserId: userId, status: WinnerStatus.REROLLED },
        });
        wasRerolledFromGiveaway = !!rerolledRow;
      }

      return {
        status: 'ended',
        giveaway: pub.giveaway,
        isParticipating: false,
        winner: pub.winners[0] ?? null,
        winners: pub.winners,
        isWinner: false,
        wasRerolledFromGiveaway,
        joinCommand: pub.keyword,
        entryMode: pub.entryMode,
      };
    }

    // active — only per-user check left
    let isParticipating = false;
    if (userId && pub.giveaway) {
      const inSet = await this.redis.sismember(`giveaway:participants:${pub.giveaway.id}`, userId);
      if (inSet !== 1) {
        const participant = await this.prisma.participant.findFirst({
          where: { giveawayId: pub.giveaway.id, twitchUserId: userId },
        });
        isParticipating = !!participant && participant.isEligible;
      } else {
        isParticipating = true;
      }
    }

    return {
      status: 'active',
      giveaway: pub.giveaway,
      isParticipating,
      winner: null,
      isWinner: false,
      wasRerolledFromGiveaway: false,
      joinCommand: pub.keyword,
      entryMode: pub.entryMode,
    };
  }

  // ─── Active context cache (Redis — shared across all pods) ──────────────

  private _ctxCacheKey(channelId: string) {
    return `ext:ctx:${channelId}`;
  }

  private async _getActiveContext(channelId: string) {
    const raw = await this.redis.get(this._ctxCacheKey(channelId));
    if (raw) {
      try {
        return JSON.parse(raw) as {
          streamerId: string;
          encryptedToken: string;
          giveawayId: string;
          rules: GiveawayRule | null;
        };
      } catch {
        /* fallthrough to DB */
      }
    }

    const streamer = await this.prisma.streamer.findUnique({
      where: { twitchChannelId: channelId },
    });
    if (!streamer?.accessToken) return null;

    const activeGiveaway = await this.prisma.giveaway.findFirst({
      where: { streamerId: streamer.id, status: GiveawayStatus.ACTIVE },
      orderBy: { startedAt: 'desc' },
      include: { rules: true },
    });
    if (!activeGiveaway) return null;

    const ctx = {
      streamerId: streamer.id,
      encryptedToken: streamer.accessToken,
      giveawayId: activeGiveaway.id,
      rules: activeGiveaway.rules ?? null,
    };
    await this.redis.set(this._ctxCacheKey(channelId), JSON.stringify(ctx), GIVEAWAY_CACHE_TTL);
    return ctx;
  }

  /** Called by ExtensionStreamerService on giveaway start/stop — invalidates on all pods instantly */
  invalidateGiveawayCache(channelId: string): void {
    void this.redis.del(this._ctxCacheKey(channelId));
    void this.redis.del(this._viewerStateCacheKey(channelId));
  }

  private async _getUsername(userId: string, accessToken: string): Promise<string> {
    const cacheKey = `ext:username:${userId}`;
    const cached = await this.redis.get(cacheKey);
    if (cached) return cached;

    const helixUser = await this.twitch.getUserById(userId, accessToken).catch(() => null);
    const name = helixUser?.display_name ?? helixUser?.login ?? `user_${userId}`;
    await this.redis.set(cacheKey, name, USERNAME_CACHE_TTL);
    return name;
  }

  // ─── Join ─────────────────────────────────────────────────────────────────

  async joinGiveaway(
    channelId: string,
    userId: string,
  ): Promise<{ count: number; alreadyJoined: boolean; eligible: boolean; reason?: string }> {
    // Atomic rate limit: SET NX EX — if key exists the request is a duplicate within 10s window.
    // Prevents JWT replay spam without setnx+expire race condition.
    const rateLimitKey = `ext:joinrl:${channelId}:${userId}`;
    const acquired = await this.redis.getClient().set(rateLimitKey, '1', 'EX', 10, 'NX');
    if (!acquired) {
      // Already attempted recently — return current state without re-processing
      const ctx = await this._getActiveContext(channelId);
      if (!ctx)
        return { count: 0, alreadyJoined: false, eligible: false, reason: 'No active giveaway' };
      const alreadyInSet = await this.redis.sismember(
        `giveaway:participants:${ctx.giveawayId}`,
        userId,
      );
      const countRaw = await this.redis.get(`giveaway:count:eligible:${ctx.giveawayId}`);
      return { count: Number(countRaw ?? 0), alreadyJoined: alreadyInSet === 1, eligible: true };
    }

    const ctx = await this._getActiveContext(channelId);
    if (!ctx)
      return { count: 0, alreadyJoined: false, eligible: false, reason: 'No active giveaway' };

    const { giveawayId, encryptedToken, rules } = ctx;

    const participantSetKey = `giveaway:participants:${giveawayId}`;
    const alreadyInRedis = await this.redis.sismember(participantSetKey, userId);
    if (alreadyInRedis === 1) {
      const countRaw = await this.redis.get(`giveaway:count:eligible:${giveawayId}`);
      return { count: Number(countRaw ?? 0), alreadyJoined: true, eligible: true };
    }

    let accessToken = '';
    try {
      accessToken = this.crypto.decrypt(encryptedToken);
    } catch {
      /* continue with empty token */
    }

    const twitchUsername = accessToken
      ? await this._getUsername(userId, accessToken)
      : `user_${userId}`;

    let eligible = true;
    let rejectionReason: string | undefined;
    if (rules && accessToken) {
      try {
        const result = await this.rulesEngine.evaluateRules(
          giveawayId,
          { twitchUserId: userId, twitchUsername },
          rules,
          accessToken,
          channelId,
        );
        eligible = result.eligible;
        rejectionReason = result.rejectionReason;
      } catch (err) {
        this.logger.warn(`Rules eval failed for ${userId}: ${String(err)}`);
      }
    }

    const bitOffset = Number(BigInt(userId) % BigInt(2 ** 32));
    await this.redis.checkAndRegisterParticipant(giveawayId, userId, bitOffset, eligible);

    const countRaw = await this.redis.get(`giveaway:count:eligible:${giveawayId}`);
    const count = Number(countRaw ?? 1);

    void this._persistJoinAsync(giveawayId, userId, twitchUsername, eligible, rejectionReason);

    if (eligible) {
      this.pubsub.broadcast(channelId, { type: 'participant_added', count, userId });
    }

    return { count, alreadyJoined: false, eligible, reason: rejectionReason };
  }

  private async _persistJoinAsync(
    giveawayId: string,
    twitchUserId: string,
    twitchUsername: string,
    isEligible: boolean,
    rejectionReason: string | undefined,
  ): Promise<void> {
    try {
      const user = await this.prisma.user.upsert({
        where: { twitchUserId },
        create: { twitchUserId, twitchUsername },
        update: { twitchUsername },
      });
      await this.prisma.participant.upsert({
        where: { giveawayId_twitchUserId: { giveawayId, twitchUserId } },
        create: {
          giveawayId,
          twitchUserId,
          twitchUsername,
          isEligible,
          rejectionReason,
          userId: user.id,
        },
        update: {},
      });
    } catch (err) {
      this.logger.error(`Background persist failed for ${twitchUserId}: ${String(err)}`);
    }
  }

  async claimWin(giveawayId: string, userId: string): Promise<void> {
    await this.prisma.winner.updateMany({
      where: { giveawayId, twitchUserId: userId },
      data: { respondedAt: new Date() },
    });
  }
}
