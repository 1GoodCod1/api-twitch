import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import {
  PUBG_KEYS,
  PUBG_MEMBER_SEP,
  type PublicGiveawayDrawState,
  type PublicGiveawayMeta,
} from '../public-giveaway/public-giveaway.constants.js';
import { messageMatchesKeywordAsWhole } from '../twitch-chat/chat-keyword.util.js';
import {
  FAIRNESS_ALGORITHM_V1,
  FAIRNESS_ALGORITHM_V2,
  buildCanonicalPoolTickets,
  computeProvablyFairRollV2,
  findTicketOwner,
  generateServerSeedPair,
  type PoolCandidateInput,
  type TicketedPoolEntry,
} from './fairness-crypto.util.js';
import {
  DRAND_QUICKNET_CHAIN_INFO,
  DrandInvalidSignatureError,
  computeTargetDrandRound,
  drandRoundForStamp,
  fetchAndVerifyQuicknetRound,
  type VerifiedDrandBeacon,
} from './drand.client.js';
import { LuckBalanceService, type LuckEntryMeta } from './luck-balance.service.js';
import { parseLuckConfig, type LuckEvent } from './luck-balance.util.js';
import { parseRandomOrgProof } from './random-org.client.js';
import { requestFreeTimestamp, requestTimestamp, type TimestampProof } from './timestamp.client.js';
import type {
  FairnessEntryPublicRow,
  FairnessLuckBalanceView,
  FairnessLuckBreakdown,
  FairnessCommitProof,
  FairnessFailedAttemptView,
  FairnessProofSummary,
  FairnessRollOutcome,
  FairnessRollPublicView,
  FairnessSourceType,
  FairnessWinnerView,
  PublicFairnessCertificate,
  PublicFairnessPoolResponse,
  ViewerParticipationItem,
  ViewerParticipationOutcome,
} from './fairness.types.js';

const ENTRY_BATCH_SIZE = 1000;
const MAX_PUBLIC_POOL_EXPORT = 15_000;

@Injectable()
export class FairnessService {
  private readonly logger = new Logger(FairnessService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Optional() private readonly luck?: LuckBalanceService,
  ) {}

  protected fetchDrandRound(targetRound: number): Promise<VerifiedDrandBeacon> {
    return fetchAndVerifyQuicknetRound(targetRound);
  }

  /** Метка времени RFC 3161 на коммит броска. В тестах сеть не трогаем. */
  protected stampCommit(payload: string): Promise<TimestampProof | null> {
    if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) return Promise.resolve(null);
    return requestTimestamp(payload, { perAuthorityMs: 2500 }).catch(() => null);
  }

  private extractGiveawayEntryMeta(settingsRaw: unknown): {
    entryMode: string;
    keywords: string[];
  } {
    const s =
      settingsRaw && typeof settingsRaw === 'object'
        ? (settingsRaw as Record<string, unknown>)
        : {};
    const rawMode = typeof s.entryMode === 'string' ? s.entryMode.trim().toLowerCase() : 'keyword';
    const keyword = typeof s.keyword === 'string' ? s.keyword.trim() : '';
    if (rawMode === 'channel_points') {
      return { entryMode: 'channel_points', keywords: [] };
    }
    if (rawMode === 'any_message' || (!keyword && rawMode !== 'keyword')) {
      return { entryMode: 'any_message', keywords: [] };
    }
    return { entryMode: 'keyword', keywords: keyword ? [keyword] : [] };
  }

  /**
   * Создаёт или возвращает криптографическую сессию для розыгрыша стримера.
   */
  async ensureStreamerSession(giveawayId: string) {
    const existing = await this.prisma.fairnessSession.findUnique({
      where: { giveawayId },
    });
    if (existing) return existing;

    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id: giveawayId },
      include: { streamer: true },
    });
    if (!giveaway) {
      throw new NotFoundException(`Giveaway ${giveawayId} not found`);
    }

    const { serverSeed, serverSeedHash } = generateServerSeedPair();
    const { entryMode, keywords } = this.extractGiveawayEntryMeta(giveaway.settings);
    const channelLogin = (
      giveaway.streamer.twitchUsername ||
      giveaway.streamer.twitchChannelName ||
      ''
    ).toLowerCase();
    const channelDisplayName =
      giveaway.streamer.twitchChannelName || giveaway.streamer.twitchUsername || channelLogin;

    const isClosed = giveaway.status === 'ENDED' || giveaway.status === 'CANCELLED';
    const created = await this.prisma.fairnessSession.upsert({
      where: { giveawayId },
      update: {},
      create: {
        giveawayId,
        source: 'STREAMER',
        channelId: giveaway.streamer.twitchChannelId,
        channelLogin,
        channelDisplayName,
        channelAvatar: giveaway.streamer.twitchAvatar ?? null,
        title: giveaway.title || 'Розыгрыш',
        entryMode,
        keywords,
        winnersCount: giveaway.winnersCount ?? 1,
        serverSeed,
        serverSeedHash,
        seedRevealed: isClosed,
        seedRevealedAt: isClosed ? new Date() : null,
        status: giveaway.status,
        startedAt: giveaway.startedAt ?? giveaway.createdAt,
        endedAt: giveaway.endedAt ?? null,
      },
    });

    if (isClosed) {
      const existingParticipants = await this.prisma.participant.findMany({
        where: { giveawayId, isEligible: true },
        orderBy: [{ entryTimestamp: 'asc' }, { twitchUserId: 'asc' }],
      });
      if (existingParticipants.length > 0) {
        await this.snapshotPoolEntriesIfEmpty(giveawayId, existingParticipants);
        return (await this.prisma.fairnessSession.findUnique({ where: { giveawayId } })) ?? created;
      }
    }

    return created;
  }

  /**
   * Создаёт криптографическую сессию для быстрого публичного отбора (/draw).
   */
  async createPublicDrawSession(params: {
    giveawayId: string;
    channelId: string;
    channelLogin: string;
    channelDisplayName?: string;
    channelAvatar?: string | null;
    anyMessage: boolean;
    keywords: string[];
    winnersCount: number;
    createdAt: number;
  }): Promise<{ serverSeed: string; serverSeedHash: string }> {
    const { serverSeed, serverSeedHash } = generateServerSeedPair();
    const title = params.anyMessage
      ? `Отбор в чате @${params.channelLogin}`
      : `Отбор «${params.keywords.join(', ') || '+'}» · @${params.channelLogin}`;

    try {
      await this.prisma.fairnessSession.upsert({
        where: { giveawayId: params.giveawayId },
        update: {},
        create: {
          giveawayId: params.giveawayId,
          source: 'PUBLIC_DRAW',
          channelId: params.channelId,
          channelLogin: params.channelLogin.toLowerCase(),
          channelDisplayName: params.channelDisplayName || params.channelLogin,
          channelAvatar: params.channelAvatar ?? null,
          title,
          entryMode: params.anyMessage ? 'any_message' : 'keyword',
          keywords: params.keywords,
          winnersCount: params.winnersCount,
          serverSeed,
          serverSeedHash,
          seedRevealed: false,
          status: 'ACTIVE',
          startedAt: new Date(params.createdAt),
        },
      });
    } catch (err) {
      this.logger.warn(
        `Could not persist FairnessSession for public draw ${params.giveawayId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return { serverSeed, serverSeedHash };
  }

  /**
   * Сессия честности для раздачи скина: хеш сида публикуется сразу при создании,
   * пул фиксируется при розыгрыше, броски — через drand (как у остальных розыгрышей).
   */
  async createSkinDropSession(params: {
    dropId: string;
    channelId: string;
    channelLogin: string;
    channelDisplayName: string;
    channelAvatar: string | null;
    skinName: string;
    copies: number;
    startedAt: Date;
  }): Promise<{ serverSeedHash: string }> {
    const { serverSeed, serverSeedHash } = generateServerSeedPair();
    await this.prisma.fairnessSession.create({
      data: {
        giveawayId: params.dropId,
        source: 'SKIN_DROP',
        channelId: params.channelId,
        channelLogin: params.channelLogin.toLowerCase(),
        channelDisplayName: params.channelDisplayName,
        channelAvatar: params.channelAvatar,
        title: `Раздача «${params.skinName}»`,
        entryMode: 'skin_drop',
        keywords: [],
        winnersCount: params.copies,
        serverSeed,
        serverSeedHash,
        seedRevealed: false,
        status: 'ACTIVE',
        startedAt: params.startedAt,
      },
    });
    return { serverSeedHash };
  }

  /** Сид сессии — только для бросков на сервере, наружу не отдаётся до раскрытия. */
  async getSessionSeed(
    giveawayId: string,
  ): Promise<{ serverSeed: string; serverSeedHash: string } | null> {
    return this.prisma.fairnessSession.findUnique({
      where: { giveawayId },
      select: { serverSeed: true, serverSeedHash: true },
    });
  }

  /**
   * Сохраняет канонические билеты участников в FairnessEntry.
   * Если записи уже есть (например, активный розыгрыш пополнился новыми участниками),
   * дописывает ТОЛЬКО новых в конец (ticketFrom = maxTicketTo + 1), не ломая старые броски.
   */
  async snapshotPoolEntriesIfEmpty(
    giveawayId: string,
    candidates: readonly PoolCandidateInput[],
  ): Promise<{
    totalParticipants: number;
    totalTickets: number;
    participantsHash: string;
    entries: TicketedPoolEntry[];
  }> {
    return this.syncPoolEntriesAdditive(giveawayId, candidates);
  }

  /**
   * Синхронизирует пул участников для публичного отбора (/draw).
   * Дописывает новых участников в конец FairnessEntry, сохраняя старых для проверки ранних бросков.
   */
  async syncPublicPoolEntries(
    giveawayId: string,
    candidates: readonly PoolCandidateInput[],
  ): Promise<{
    totalParticipants: number;
    totalTickets: number;
    participantsHash: string;
    entries: TicketedPoolEntry[];
  }> {
    return this.syncPoolEntriesAdditive(giveawayId, candidates);
  }

  private async syncPoolEntriesAdditive(
    giveawayId: string,
    candidates: readonly PoolCandidateInput[],
  ): Promise<{
    totalParticipants: number;
    totalTickets: number;
    participantsHash: string;
    entries: TicketedPoolEntry[];
  }> {
    const existing = await this.prisma.fairnessEntry.findMany({
      where: { giveawayId },
      orderBy: { ticketFrom: 'asc' },
    });

    if (existing.length === 0) {
      const balanced = await this.luck?.apply(giveawayId, candidates, true);
      const snapshot = buildCanonicalPoolTickets(balanced?.candidates ?? candidates);
      if (snapshot.entries.length > 0) {
        for (let i = 0; i < snapshot.entries.length; i += ENTRY_BATCH_SIZE) {
          const chunk = snapshot.entries.slice(i, i + ENTRY_BATCH_SIZE);
          await this.prisma.fairnessEntry.createMany({
            data: chunk.map((e) => ({
              giveawayId,
              twitchUserId: e.twitchUserId || e.twitchUsername.toLowerCase(),
              twitchUsername: e.twitchUsername,
              entryWeight: e.entryWeight,
              ticketFrom: e.ticketFrom,
              ticketTo: e.ticketTo,
              entryMessage: e.entryMessage,
              entryTimestamp: e.entryTimestamp,
              isEligible: e.isEligible,
              rejectionReason: e.rejectionReason,
              ...this.luckColumns(balanced?.meta, e),
            })),
            skipDuplicates: true,
          });
        }

        await this.prisma.fairnessSession
          .update({
            where: { giveawayId },
            data: {
              totalParticipants: snapshot.totalParticipants,
              totalTickets: snapshot.totalTickets,
              participantsHash: snapshot.participantsHash,
            },
          })
          .catch(() => undefined);
      }
      return snapshot;
    }

    const existingIds = new Set(existing.map((e) => e.twitchUserId));
    const maxTicketTo = existing.reduce((max, e) => (e.ticketTo > max ? e.ticketTo : max), 0);

    const newOnly = candidates.filter((c) => {
      const uid = (c.twitchUserId || c.twitchUsername || '').trim();
      return uid.length > 0 && !existingIds.has(uid);
    });

    if (newOnly.length > 0) {
      const balanced = await this.luck?.apply(giveawayId, newOnly, false);
      const newSnapshot = buildCanonicalPoolTickets(balanced?.candidates ?? newOnly);
      let cursor = maxTicketTo + 1;
      const toInsert = newSnapshot.entries.map((e) => {
        const ticketFrom = cursor;
        const ticketTo = cursor + e.entryWeight - 1;
        cursor = ticketTo + 1;
        return {
          giveawayId,
          twitchUserId: e.twitchUserId || e.twitchUsername.toLowerCase(),
          twitchUsername: e.twitchUsername,
          entryWeight: e.entryWeight,
          ticketFrom,
          ticketTo,
          entryMessage: e.entryMessage,
          entryTimestamp: e.entryTimestamp,
          isEligible: e.isEligible,
          rejectionReason: e.rejectionReason,
          ...this.luckColumns(balanced?.meta, e),
        };
      });

      for (let i = 0; i < toInsert.length; i += ENTRY_BATCH_SIZE) {
        await this.prisma.fairnessEntry.createMany({
          data: toInsert.slice(i, i + ENTRY_BATCH_SIZE),
          skipDuplicates: true,
        });
      }

      const mergedSnapshot = buildCanonicalPoolTickets([
        ...existing.map((e) => ({
          twitchUserId: e.twitchUserId,
          twitchUsername: e.twitchUsername,
          entryWeight: e.entryWeight,
          entryMessage: e.entryMessage,
          entryTimestamp: e.entryTimestamp,
          isEligible: e.isEligible,
          rejectionReason: e.rejectionReason,
        })),
        ...newSnapshot.entries,
      ]);

      await this.prisma.fairnessSession
        .update({
          where: { giveawayId },
          data: {
            totalParticipants: mergedSnapshot.totalParticipants,
            totalTickets: mergedSnapshot.totalTickets,
            participantsHash: mergedSnapshot.participantsHash,
          },
        })
        .catch(() => undefined);

      return mergedSnapshot;
    }

    return buildCanonicalPoolTickets(
      existing.map((e) => ({
        twitchUserId: e.twitchUserId,
        twitchUsername: e.twitchUsername,
        entryWeight: e.entryWeight,
        entryMessage: e.entryMessage,
        entryTimestamp: e.entryTimestamp,
        isEligible: e.isEligible,
        rejectionReason: e.rejectionReason,
      })),
    );
  }

  private luckColumns(
    meta: Map<string, LuckEntryMeta> | undefined,
    e: { twitchUserId: string; twitchUsername: string },
  ) {
    const m = meta?.get(e.twitchUserId || e.twitchUsername.toLowerCase());
    if (!m) return {};
    return {
      baseWeight: m.baseWeight,
      luckPermille: m.luckPermille,
      luckScoreMilli: m.luckScoreMilli,
      luckInputs: { asOf: m.luckInputs.asOf, events: m.luckInputs.events.map((ev) => ({ ...ev })) },
    };
  }

  async getRemainingFrozenPool(giveawayId: string): Promise<TicketedPoolEntry[]> {
    const [entries, rolls] = await Promise.all([
      this.prisma.fairnessEntry.findMany({
        where: { giveawayId },
        orderBy: { ticketFrom: 'asc' },
      }),
      this.prisma.fairnessRoll.findMany({
        where: {
          giveawayId,
          status: 'COMPLETED',
          outcome: { in: ['WON', 'REROLLED', 'BLOCKED', 'REJECTED_BY_RULES'] },
        },
        select: { winnerTwitchUserId: true },
      }),
    ]);
    const excluded = new Set(rolls.map((r) => r.winnerTwitchUserId));
    return entries
      .filter((e) => !excluded.has(e.twitchUserId))
      .map((e) => ({
        twitchUserId: e.twitchUserId,
        twitchUsername: e.twitchUsername,
        entryWeight: e.entryWeight,
        ticketFrom: e.ticketFrom,
        ticketTo: e.ticketTo,
        entryMessage: e.entryMessage,
        entryTimestamp: e.entryTimestamp,
        isEligible: e.isEligible,
        rejectionReason: e.rejectionReason,
      }));
  }

  async updateEntryEligibility(
    giveawayId: string,
    twitchUserId: string,
    isEligible: boolean,
    rejectionReason?: string | null,
  ): Promise<void> {
    await this.prisma.fairnessEntry
      .updateMany({
        where: { giveawayId, twitchUserId },
        data: { isEligible, rejectionReason: rejectionReason ?? null },
      })
      .catch(() => undefined);
  }

  /**
   * Выполняет один детерминированный криптографический бросок DRAND-HMAC-SHA256-V2:
   * 1. Сразу фиксирует пул (participantsHash) и целевой будущий раунд drand в БД как PENDING.
   * 2. Ждёт публикации раунда drand и проверяет его BLS-подпись на сервере.
   * 3. Вычисляет победный билет через rejection sampling без modulo bias.
   */
  async executeAndRecordRoll(params: {
    giveawayId: string;
    serverSeed: string;
    poolCandidates: readonly PoolCandidateInput[];
    outcome: FairnessRollOutcome;
    rejectionReason?: string | null;
    winnerId?: string | null;
    revealSeed?: boolean;
  }): Promise<{
    rollIndex: number;
    picked: TicketedPoolEntry;
    rollView: FairnessRollPublicView;
  }> {
    const snapshot = buildCanonicalPoolTickets(params.poolCandidates);
    if (snapshot.entries.length === 0 || snapshot.totalTickets < 1) {
      throw new Error('Pool is empty');
    }

    const committedAt = new Date();

    // Номер броска + запись PENDING. Два броска одновременно получат один номер —
    // второй упрётся в @@unique([giveawayId, rollIndex]) и возьмёт следующий.
    let rollIndex = 0;
    let commitPayload = '';
    let pendingRoll: { id: string } | null = null;
    for (let attempt = 0; attempt < 3 && !pendingRoll; attempt++) {
      const lastRoll = await this.prisma.fairnessRoll.findFirst({
        where: { giveawayId: params.giveawayId },
        orderBy: { rollIndex: 'desc' },
        select: { rollIndex: true },
      });
      rollIndex = (lastRoll?.rollIndex ?? 0) + 1;
      // Раунд в строку не входит: он выводится из метки времени по жёсткому правилу
      commitPayload = `${params.giveawayId}:${snapshot.participantsHash}:${rollIndex}`;
      try {
        pendingRoll = await this.prisma.fairnessRoll.create({
          data: {
            giveawayId: params.giveawayId,
            rollIndex,
            winnerId: params.winnerId ?? null,
            algorithm: FAIRNESS_ALGORITHM_V2,
            status: 'PENDING',
            participantsCount: snapshot.totalParticipants,
            totalTickets: snapshot.totalTickets,
            participantsHash: snapshot.participantsHash,
            drandChainHash: DRAND_QUICKNET_CHAIN_INFO.hash,
            committedAt,
            commitPayload,
            payload: '',
            hmacHex: '',
            sliceHex: '',
            rollDecimal: '0',
            winningTicket: 0,
            winnerTwitchUserId: '',
            winnerUsername: '',
            winnerTicketFrom: 0,
            winnerTicketTo: 0,
            winnerWeight: 1,
            outcome: 'PENDING',
            rejectionReason: null,
          },
          select: { id: true },
        });
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === 'P2002' && attempt < 2) continue;
        throw err;
      }
    }
    if (!pendingRoll) throw new Error('Не удалось зафиксировать бросок');

    // Сначала метка времени на фиксацию, потом раунд — первый, что выходит после метки.
    // Раунд следует из метки по правилу, сервер его не выбирает; без метки — запас 2 с.
    const stamp = await this.stampCommit(commitPayload);
    const targetRound = stamp ? drandRoundForStamp(stamp.at.getTime()) : computeTargetDrandRound();
    const stampFields = stamp
      ? { commitStampToken: stamp.token, commitStampedAt: stamp.at, commitStampTsa: stamp.tsa }
      : {};
    const stampData = async () => stampFields;
    await this.prisma.fairnessRoll.update({
      where: { id: pendingRoll.id },
      data: { drandRound: targetRound, ...stampFields },
    });

    let beacon: VerifiedDrandBeacon;
    try {
      beacon = await this.fetchDrandRound(targetRound);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await this.prisma.fairnessRoll
        .update({
          where: { id: pendingRoll.id },
          data: { status: 'FAILED', outcome: 'FAILED', rejectionReason: reason },
        })
        .catch(() => undefined);

      if (err instanceof DrandInvalidSignatureError) {
        this.logger.error(
          `drand BLS signature verification failed for ${params.giveawayId} round #${targetRound}`,
        );
        throw new ServiceUnavailableException(
          'Подпись маяка случайности drand не прошла проверку. Попробуйте ещё раз.',
        );
      }

      this.logger.warn(
        `drand unavailable for ${params.giveawayId} round #${targetRound}: ${reason}`,
      );
      throw new ServiceUnavailableException(
        'Маяк случайности drand временно недоступен. Попробуйте ещё раз.',
      );
    }

    const computed = computeProvablyFairRollV2({
      serverSeed: params.serverSeed,
      giveawayId: params.giveawayId,
      participantsHash: snapshot.participantsHash,
      rollIndex,
      drandRound: beacon.round,
      drandRandomness: beacon.randomness,
      totalTickets: snapshot.totalTickets,
    });
    const winningTicket = computed.winningTicket;

    const picked = findTicketOwner(snapshot.entries, winningTicket);
    if (!picked) {
      await this.prisma.fairnessRoll
        .update({
          where: { id: pendingRoll.id },
          data: {
            status: 'FAILED',
            outcome: 'FAILED',
            rejectionReason: `Ticket ${winningTicket} not found`,
            ...(await stampData()),
          },
        })
        .catch(() => undefined);
      throw new Error(`Winning ticket ${winningTicket} not found in pool`);
    }

    const drawnAt = new Date();
    const winnerTwitchUserId = picked.twitchUserId || picked.twitchUsername.toLowerCase();
    await this.prisma.fairnessRoll.update({
      where: { id: pendingRoll.id },
      data: {
        status: 'COMPLETED',
        ...stampFields,
        drandRandomness: beacon.randomness,
        drandSignature: beacon.signature,
        drandChainHash: beacon.chainHash,
        payload: computed.payload,
        hmacHex: computed.hmacHex,
        sliceHex: computed.sliceHex,
        rollDecimal: computed.rollDecimal,
        winningTicket,
        winnerTwitchUserId,
        winnerUsername: picked.twitchUsername,
        winnerTicketFrom: picked.ticketFrom,
        winnerTicketTo: picked.ticketTo,
        winnerWeight: picked.entryWeight,
        outcome: params.outcome,
        rejectionReason: params.rejectionReason ?? null,
        drawnAt,
      },
    });

    const stampPayload = `${params.giveawayId}:${snapshot.participantsHash}:${winningTicket}`;
    void this.stampSession(params.giveawayId, stampPayload);

    if (params.revealSeed) {
      const existingSession = await this.prisma.fairnessSession
        .findUnique({ where: { giveawayId: params.giveawayId }, select: { seedRevealedAt: true } })
        .catch(() => null);
      await this.prisma.fairnessSession
        .update({
          where: { giveawayId: params.giveawayId },
          data: {
            participantsHash: snapshot.participantsHash,
            seedRevealed: true,
            seedRevealedAt: existingSession?.seedRevealedAt ?? drawnAt,
          },
        })
        .catch(() => undefined);
    } else {
      await this.prisma.fairnessSession
        .update({
          where: { giveawayId: params.giveawayId },
          data: {
            participantsHash: snapshot.participantsHash,
          },
        })
        .catch(() => undefined);
    }

    return {
      rollIndex,
      picked,
      rollView: {
        rollIndex,
        algorithm: FAIRNESS_ALGORITHM_V2,
        participantsCount: snapshot.totalParticipants,
        totalTickets: snapshot.totalTickets,
        participantsHash: snapshot.participantsHash,
        payload: computed.payload,
        hmacHex: computed.hmacHex,
        sliceHex: computed.sliceHex,
        rollDecimal: computed.rollDecimal,
        winningTicket,
        winnerTwitchUserId,
        winnerUsername: picked.twitchUsername,
        winnerTicketFrom: picked.ticketFrom,
        winnerTicketTo: picked.ticketTo,
        winnerWeight: picked.entryWeight,
        outcome: params.outcome,
        rejectionReason: params.rejectionReason ?? null,
        drawnAt: drawnAt.toISOString(),
        drand: {
          round: beacon.round,
          randomness: beacon.randomness,
          signature: beacon.signature,
          chainHash: beacon.chainHash,
        },
        commit: {
          payload: commitPayload,
          committedAt: committedAt.toISOString(),
          stampToken: stampFields.commitStampToken ?? null,
          stampedAt: stampFields.commitStampedAt ? stampFields.commitStampedAt.toISOString() : null,
          tsa: stampFields.commitStampTsa ?? null,
        },
        randomOrg: null,
      },
    };
  }

  async attachWinnerIdToRoll(
    giveawayId: string,
    rollIndex: number,
    winnerId: string,
    revealSeed: boolean,
  ): Promise<void> {
    await this.prisma.fairnessRoll
      .update({
        where: { giveawayId_rollIndex: { giveawayId, rollIndex } },
        data: { winnerId, outcome: 'WON' },
      })
      .catch(() => undefined);

    if (revealSeed) {
      const existing = await this.prisma.fairnessSession
        .findUnique({ where: { giveawayId }, select: { seedRevealedAt: true } })
        .catch(() => null);
      await this.prisma.fairnessSession
        .update({
          where: { giveawayId },
          data: { seedRevealed: true, seedRevealedAt: existing?.seedRevealedAt ?? new Date() },
        })
        .catch(() => undefined);
    }
  }

  async markRollOutcomeByWinnerId(
    winnerId: string,
    outcome: 'REROLLED' | 'BLOCKED',
    reason?: string | null,
  ): Promise<void> {
    await this.prisma.fairnessRoll
      .updateMany({
        where: { winnerId },
        data: {
          outcome,
          ...(reason !== undefined ? { rejectionReason: reason } : {}),
        },
      })
      .catch(() => undefined);
  }

  async markRollRejectedByRules(
    giveawayId: string,
    rollIndex: number,
    reason?: string | null,
  ): Promise<void> {
    await this.prisma.fairnessRoll
      .update({
        where: { giveawayId_rollIndex: { giveawayId, rollIndex } },
        data: { outcome: 'REJECTED_BY_RULES', rejectionReason: reason ?? 'RULES_REJECTED' },
      })
      .catch(() => undefined);
  }

  async markPublicRollsRerolled(giveawayId: string, count = 1): Promise<void> {
    const take = Math.max(1, count);
    const latestWon = await this.prisma.fairnessRoll
      .findMany({
        where: { giveawayId, status: 'COMPLETED', outcome: 'WON' },
        orderBy: { rollIndex: 'desc' },
        take,
        select: { id: true },
      })
      .catch(() => []);
    if (latestWon.length === 0) return;

    await this.prisma.fairnessRoll
      .updateMany({
        where: { id: { in: latestWon.map((r) => r.id) } },
        data: { outcome: 'REROLLED', rejectionReason: 'MANUAL_REROLL' },
      })
      .catch(() => undefined);
  }

  /**
   * Завершает сессию честности, фиксирует билеты (если роллов не было) и раскрывает serverSeed.
   */
  async finalizeStreamerSession(giveawayId: string, status: 'ENDED' | 'CANCELLED'): Promise<void> {
    try {
      const session = await this.ensureStreamerSession(giveawayId);
      const participants = await this.prisma.participant.findMany({
        where: { giveawayId },
        orderBy: [{ entryTimestamp: 'asc' }, { twitchUserId: 'asc' }],
      });
      if (participants.length > 0) {
        await this.snapshotPoolEntriesIfEmpty(giveawayId, participants);
      }
      await this.prisma.fairnessSession.update({
        where: { giveawayId },
        data: {
          status,
          endedAt: new Date(),
          seedRevealed: true,
          seedRevealedAt: session.seedRevealedAt ?? new Date(),
        },
      });
    } catch (err) {
      this.logger.warn(
        `finalizeStreamerSession(${giveawayId}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async finalizePublicDrawSession(giveawayId: string, membersSnapshot?: string[]): Promise<void> {
    try {
      const session = await this.prisma.fairnessSession.findUnique({ where: { giveawayId } });
      if (!session) return;

      if (membersSnapshot && membersSnapshot.length > 0) {
        const joined = await this.joinedTimes(giveawayId);
        const parsed = membersSnapshot.map((m) =>
          this.parsePubgMember(m, session.startedAt, joined),
        );
        await this.snapshotPoolEntriesIfEmpty(giveawayId, parsed);
      }

      await this.prisma.fairnessSession.update({
        where: { giveawayId },
        data: {
          status: 'ENDED',
          endedAt: new Date(),
          seedRevealed: true,
          seedRevealedAt: session.seedRevealedAt ?? new Date(),
        },
      });
    } catch (err) {
      this.logger.warn(
        `finalizePublicDrawSession(${giveawayId}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async resetStreamerSessionOnRestart(giveawayId: string): Promise<void> {
    try {
      const { serverSeed, serverSeedHash } = generateServerSeedPair();
      await this.prisma.fairnessEntry.deleteMany({ where: { giveawayId } });
      await this.prisma.fairnessRoll.deleteMany({ where: { giveawayId } });
      await this.prisma.fairnessSession
        .update({
          where: { giveawayId },
          data: {
            serverSeed,
            serverSeedHash,
            seedRevealed: false,
            seedRevealedAt: null,
            totalParticipants: 0,
            totalTickets: 0,
            participantsHash: null,
            startedAt: new Date(),
          },
        })
        .catch(() => undefined);
    } catch {
      // ignore if session did not exist
    }
  }

  private parsePubgMember(
    member: string,
    startedAt: Date,
    joined?: Map<string, Date>,
  ): PoolCandidateInput {
    const sep = member.indexOf(PUBG_MEMBER_SEP);
    const twitchUserId = sep === -1 ? member.toLowerCase() : member.slice(0, sep);
    const twitchUsername = sep === -1 ? member : member.slice(sep + 1);
    return {
      twitchUserId,
      twitchUsername,
      entryWeight: 1,
      entryTimestamp: joined?.get(twitchUserId) ?? startedAt,
      isEligible: true,
    };
  }

  private async joinedTimes(giveawayId: string): Promise<Map<string, Date>> {
    const raw = await this.redis
      .getClient()
      .hgetall(PUBG_KEYS.joined(giveawayId))
      .catch(() => ({}) as Record<string, string>);
    const times = new Map<string, Date>();
    for (const [id, value] of Object.entries(raw ?? {})) {
      const ms = Number(value);
      if (Number.isFinite(ms) && ms > 0) times.set(id, new Date(ms));
    }
    return times;
  }

  /**
   * Возвращает полный список участий зрителя (STREAMER + PUBLIC_DRAW, активные + завершённые)
   * с их билетами, шансами, результатами ролла и крипто-доказательством.
   */
  async getViewerParticipations(twitchUserId: string): Promise<ViewerParticipationItem[]> {
    const cleanId = (twitchUserId || '').trim();
    if (!cleanId) return [];

    const [fairnessEntries, dbParticipants] = await Promise.all([
      this.prisma.fairnessEntry.findMany({
        where: { twitchUserId: cleanId },
        include: {
          session: {
            include: {
              rolls: { where: { status: 'COMPLETED' }, orderBy: { rollIndex: 'asc' } },
            },
          },
        },
        orderBy: { entryTimestamp: 'desc' },
        take: 150,
      }),
      this.prisma.participant.findMany({
        where: { twitchUserId: cleanId },
        include: {
          giveaway: {
            include: {
              streamer: true,
              winners: {
                include: { user: { select: { twitchAvatar: true } } },
                orderBy: { wonAt: 'asc' },
              },
            },
          },
        },
        orderBy: { entryTimestamp: 'desc' },
        take: 150,
      }),
    ]);

    const itemsMap = new Map<string, ViewerParticipationItem>();
    const streamerWinnersByGiveaway = new Map<
      string,
      (typeof dbParticipants)[number]['giveaway']['winners']
    >();
    for (const p of dbParticipants) {
      streamerWinnersByGiveaway.set(p.giveawayId, p.giveaway.winners);
    }

    // Если есть завершённые/проведённые сессии STREAMER в FairnessEntry, но зритель не попал в dbParticipants выборку — подгрузим Winner строки
    const missingWinnerGiveawayIds = fairnessEntries
      .filter(
        (fe) => fe.session.source === 'STREAMER' && !streamerWinnersByGiveaway.has(fe.giveawayId),
      )
      .map((fe) => fe.giveawayId);

    if (missingWinnerGiveawayIds.length > 0) {
      const extraWinners = await this.prisma.winner.findMany({
        where: { giveawayId: { in: missingWinnerGiveawayIds } },
        include: { user: { select: { twitchAvatar: true } } },
        orderBy: { wonAt: 'asc' },
      });
      for (const w of extraWinners) {
        const list = streamerWinnersByGiveaway.get(w.giveawayId) ?? [];
        list.push(w);
        streamerWinnersByGiveaway.set(w.giveawayId, list);
      }
    }

    // 1. Обрабатываем зафиксированные записи из FairnessEntry (STREAMER и PUBLIC_DRAW)
    for (const fe of fairnessEntries) {
      const s = fe.session;
      const rollsView = this.mapRollsPublic(s.rolls);
      const dbWinners = streamerWinnersByGiveaway.get(fe.giveawayId) ?? [];

      const winnersView = this.buildWinnersView(s.source, rollsView, dbWinners);
      const totalTickets = Math.max(1, s.totalTickets || fe.ticketTo);
      const totalParticipants = Math.max(1, s.totalParticipants || 1);
      const winChancePercent = fe.isEligible
        ? Number(((fe.entryWeight / totalTickets) * 100).toFixed(4))
        : 0;

      const { outcome, rerollReason } = this.resolveMyOutcome({
        twitchUserId: cleanId,
        isEligible: fe.isEligible,
        status: s.status as 'ACTIVE' | 'ENDED' | 'CANCELLED',
        winners: winnersView,
        rolls: rollsView,
      });

      itemsMap.set(fe.giveawayId, {
        giveawayId: fe.giveawayId,
        source: s.source as FairnessSourceType,
        title: s.title,
        status: this.normalizeStatus(s.status),
        startedAt: s.startedAt.toISOString(),
        endedAt: s.endedAt ? s.endedAt.toISOString() : null,
        entryMode: s.entryMode,
        keywords: Array.isArray(s.keywords) ? (s.keywords as string[]) : [],
        channel: {
          channelId: s.channelId,
          login: s.channelLogin,
          displayName: s.channelDisplayName,
          avatar: s.channelAvatar ?? null,
        },
        myEntry: {
          twitchUserId: fe.twitchUserId,
          username: fe.twitchUsername,
          entryTimestamp: fe.entryTimestamp.toISOString(),
          entryMessage: fe.entryMessage ?? null,
          entryWeight: fe.entryWeight,
          isEligible: fe.isEligible,
          rejectionReason: fe.rejectionReason ?? null,
          ticketFrom: fe.ticketFrom,
          ticketTo: fe.ticketTo,
          totalParticipants,
          totalTickets,
          winChancePercent,
          outcome,
          rerollReason,
          luck: this.parseLuckView(s.luckBalance)
            ? await this.luck?.preview(fe.giveawayId, fe.twitchUserId).catch(() => null)
            : null,
        },
        winners: winnersView,
        fairness: {
          algorithm: this.resolveSummaryAlgorithm(rollsView),
          serverSeedHash: s.serverSeedHash,
          seedRevealed: s.seedRevealed,
          serverSeed: s.seedRevealed ? s.serverSeed : null,
          seedRevealedAt: s.seedRevealedAt ? s.seedRevealedAt.toISOString() : null,
          participantsHash: s.participantsHash ?? null,
          winnersCount: s.winnersCount,
          rolls: rollsView,
        },
      });
    }

    // 2. Обрабатываем активные (ещё без ролла) или исторические участия из Participant
    for (const p of dbParticipants) {
      if (itemsMap.has(p.giveawayId)) continue;

      const g = p.giveaway;
      const session = await this.ensureStreamerSession(g.id).catch(() => null);
      const rolls = session
        ? await this.prisma.fairnessRoll.findMany({
            where: { giveawayId: g.id, status: 'COMPLETED' },
            orderBy: { rollIndex: 'asc' },
          })
        : [];
      const rollsView = this.mapRollsPublic(rolls);

      // Живой расчёт позиции билета для активного розыгрыша до первого ролла
      const allPool = await this.prisma.participant.findMany({
        where: { giveawayId: g.id, isEligible: true },
        select: {
          twitchUserId: true,
          twitchUsername: true,
          entryWeight: true,
          entryTimestamp: true,
        },
        orderBy: [{ entryTimestamp: 'asc' }, { twitchUserId: 'asc' }],
      });
      const liveSnapshot = buildCanonicalPoolTickets(allPool);
      const myLiveTicket = liveSnapshot.entries.find((e) => e.twitchUserId === cleanId) ?? null;

      const totalParticipants = Math.max(liveSnapshot.totalParticipants, p.isEligible ? 1 : 0);
      const totalTickets = Math.max(liveSnapshot.totalTickets, p.isEligible ? p.entryWeight : 0);
      // Пока список открыт — предварительные билеты по балансу; шанс примерный: у остальных считаем обычную долю
      const luckPreview =
        g.status === 'ACTIVE' || g.status === 'PENDING'
          ? await this.luck?.preview(g.id, cleanId, p.entryWeight).catch(() => null)
          : null;
      const others = Math.max(0, totalTickets - p.entryWeight);
      const winChancePercent =
        !p.isEligible || totalTickets <= 0
          ? 0
          : luckPreview && luckPreview.mode !== 'off'
            ? Number(
                (
                  (luckPreview.weight /
                    (luckPreview.weight +
                      others * (luckPreview.normalWeight / luckPreview.baseWeight))) *
                  100
                ).toFixed(4),
              )
            : Number(((p.entryWeight / totalTickets) * 100).toFixed(4));

      const { entryMode, keywords } = this.extractGiveawayEntryMeta(g.settings);
      const winnersView = this.buildWinnersView('STREAMER', rollsView, g.winners);
      const normStatus = this.normalizeStatus(g.status);
      const { outcome, rerollReason } = this.resolveMyOutcome({
        twitchUserId: cleanId,
        isEligible: p.isEligible,
        status: normStatus,
        winners: winnersView,
        rolls: rollsView,
      });

      const channelLogin = (
        g.streamer.twitchUsername ||
        g.streamer.twitchChannelName ||
        ''
      ).toLowerCase();

      itemsMap.set(g.id, {
        giveawayId: g.id,
        source: 'STREAMER',
        title: g.title || 'Розыгрыш',
        status: normStatus,
        startedAt: (g.startedAt ?? g.createdAt).toISOString(),
        endedAt: g.endedAt ? g.endedAt.toISOString() : null,
        entryMode,
        keywords,
        channel: {
          channelId: g.streamer.twitchChannelId,
          login: channelLogin,
          displayName: g.streamer.twitchChannelName || g.streamer.twitchUsername || channelLogin,
          avatar: g.streamer.twitchAvatar ?? null,
        },
        myEntry: {
          twitchUserId: p.twitchUserId,
          username: p.twitchUsername,
          entryTimestamp: p.entryTimestamp.toISOString(),
          entryMessage: p.entryMessage ?? null,
          entryWeight: p.entryWeight,
          isEligible: p.isEligible,
          rejectionReason: p.rejectionReason ?? null,
          ticketFrom: myLiveTicket?.ticketFrom ?? null,
          ticketTo: myLiveTicket?.ticketTo ?? null,
          totalParticipants,
          totalTickets,
          winChancePercent,
          outcome,
          rerollReason,
          luck: luckPreview && luckPreview.mode !== 'off' ? luckPreview : null,
        },
        winners: winnersView,
        fairness: {
          algorithm: this.resolveSummaryAlgorithm(rollsView),
          serverSeedHash: session?.serverSeedHash ?? '',
          seedRevealed: session?.seedRevealed ?? false,
          serverSeed: session?.seedRevealed ? session.serverSeed : null,
          seedRevealedAt: session?.seedRevealedAt ? session.seedRevealedAt.toISOString() : null,
          participantsHash:
            session?.participantsHash ??
            (liveSnapshot.totalParticipants > 0 ? liveSnapshot.participantsHash : null),
          winnersCount: g.winnersCount ?? 1,
          rolls: rollsView,
        },
      });
    }

    // 3. Проверяем прямо сейчас активные быстрые отборы (/draw) в Redis
    try {
      const activePubgIds = await this.redis.smembers(PUBG_KEYS.active);
      for (const pubgId of activePubgIds) {
        if (itemsMap.has(pubgId)) continue;
        const isMember = await this.redis.sismember(PUBG_KEYS.ids(pubgId), cleanId);
        if (isMember !== 1) continue;

        const [metaRaw, count, session] = await Promise.all([
          this.redis.get(PUBG_KEYS.meta(pubgId)),
          this.redis.scard(PUBG_KEYS.names(pubgId)),
          this.prisma.fairnessSession.findUnique({
            where: { giveawayId: pubgId },
            include: { rolls: { where: { status: 'COMPLETED' }, orderBy: { rollIndex: 'asc' } } },
          }),
        ]);
        if (!metaRaw) continue;
        const meta = JSON.parse(metaRaw) as PublicGiveawayMeta & { serverSeedHash?: string };
        const total = Math.max(1, count);
        const rollsView = session ? this.mapRollsPublic(session.rolls) : [];
        const winnersView = this.buildWinnersView('PUBLIC_DRAW', rollsView, []);

        itemsMap.set(pubgId, {
          giveawayId: pubgId,
          source: 'PUBLIC_DRAW',
          title:
            session?.title ??
            (meta.anyMessage
              ? `Отбор в чате @${meta.channelLogin}`
              : `Отбор «${meta.keywords.join(', ') || '+'}» · @${meta.channelLogin}`),
          status: meta.status === 'active' ? 'ACTIVE' : 'ENDED',
          startedAt: new Date(meta.createdAt).toISOString(),
          endedAt: meta.endsAt ? new Date(meta.endsAt).toISOString() : null,
          entryMode: meta.anyMessage ? 'any_message' : 'keyword',
          keywords: meta.keywords,
          channel: {
            channelId: meta.channelId,
            login: meta.channelLogin,
            displayName: session?.channelDisplayName ?? meta.channelLogin,
            avatar: session?.channelAvatar ?? null,
          },
          myEntry: {
            twitchUserId: cleanId,
            username: '',
            entryTimestamp: new Date(meta.createdAt).toISOString(),
            entryMessage: meta.anyMessage ? 'Сообщение в чате' : (meta.keywords[0] ?? null),
            entryWeight: 1,
            isEligible: true,
            rejectionReason: null,
            ticketFrom: null,
            ticketTo: null,
            totalParticipants: total,
            totalTickets: total,
            winChancePercent: Number(((1 / total) * 100).toFixed(4)),
            outcome: winnersView.length > 0 ? 'NOT_SELECTED' : 'PENDING_DRAW',
            rerollReason: null,
          },
          winners: winnersView,
          fairness: {
            algorithm: this.resolveSummaryAlgorithm(rollsView),
            serverSeedHash: session?.serverSeedHash ?? meta.serverSeedHash ?? '',
            seedRevealed: session?.seedRevealed ?? false,
            serverSeed: session?.seedRevealed ? session.serverSeed : null,
            seedRevealedAt: session?.seedRevealedAt ? session.seedRevealedAt.toISOString() : null,
            participantsHash: session?.participantsHash ?? null,
            winnersCount: meta.winnersCount,
            rolls: rollsView,
          },
        });
      }
    } catch {
      // Redis fallback ignore
    }

    return [...itemsMap.values()].sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
    );
  }

  /**
   * Лента последних розыгрышей для главной страницы честности.
   * Один пункт — один выигрыш: кто, где и вместо кого, если был реролл.
   */
  async listRecentFairness(opts?: { channel?: string; date?: string; limit?: number }): Promise<{
    items: Array<{
      giveawayId: string;
      rollIndex: number;
      outcome: 'WON' | 'REROLLED';
      drawnAt: string;
      winnerUsername: string;
      replacedUsername: string | null;
      channelLogin: string;
      channelDisplayName: string;
      placeLabel: string;
    }>;
    channels: string[];
  }> {
    const limit = Math.min(50, Math.max(1, opts?.limit ?? 30));
    const channel = opts?.channel?.trim().toLowerCase() || undefined;
    let drawnRange: { gte: Date; lt: Date } | undefined;
    if (opts?.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
      const start = new Date(`${opts.date}T00:00:00`);
      const end = new Date(start);
      end.setDate(end.getDate() + 1);
      if (!Number.isNaN(start.getTime())) drawnRange = { gte: start, lt: end };
    }

    const rolls = await this.prisma.fairnessRoll.findMany({
      where: {
        status: 'COMPLETED',
        outcome: { in: ['WON', 'REROLLED'] },
        ...(drawnRange ? { drawnAt: drawnRange } : {}),
        ...(channel ? { session: { channelLogin: channel } } : {}),
      },
      orderBy: { drawnAt: 'desc' },
      take: limit,
      include: {
        session: {
          select: {
            channelLogin: true,
            channelDisplayName: true,
            keywords: true,
            entryMode: true,
          },
        },
      },
    });

    const giveawayIds = [...new Set(rolls.map((roll) => roll.giveawayId))];
    const allSessionRolls = giveawayIds.length
      ? await this.prisma.fairnessRoll.findMany({
          where: {
            giveawayId: { in: giveawayIds },
            status: 'COMPLETED',
            outcome: { in: ['WON', 'REROLLED', 'BLOCKED'] },
          },
          orderBy: { rollIndex: 'asc' },
          select: { giveawayId: true, rollIndex: true, outcome: true, winnerUsername: true },
        })
      : [];

    const rollsByGiveaway = new Map<string, typeof allSessionRolls>();
    for (const r of allSessionRolls) {
      const list = rollsByGiveaway.get(r.giveawayId) ?? [];
      list.push(r);
      rollsByGiveaway.set(r.giveawayId, list);
    }

    const channelRows = await this.prisma.fairnessSession.findMany({
      where: { rolls: { some: { status: 'COMPLETED', outcome: { in: ['WON', 'REROLLED'] } } } },
      select: { channelLogin: true },
      distinct: ['channelLogin'],
      orderBy: { channelLogin: 'asc' },
      take: 100,
    });

    return {
      channels: channelRows.map((row) => row.channelLogin).filter(Boolean),
      items: rolls.map((roll) => {
        const sessionHistory = rollsByGiveaway.get(roll.giveawayId) ?? [];
        const preceding = sessionHistory.filter((item) => item.rollIndex < roll.rollIndex);
        const immediatePrev = preceding.length > 0 ? preceding[preceding.length - 1] : null;
        const replacedUsername =
          immediatePrev && immediatePrev.outcome === 'REROLLED'
            ? immediatePrev.winnerUsername
            : null;
        return {
          giveawayId: roll.giveawayId,
          rollIndex: roll.rollIndex,
          outcome: roll.outcome === 'REROLLED' ? 'REROLLED' : 'WON',
          drawnAt: roll.drawnAt.toISOString(),
          winnerUsername: roll.winnerUsername,
          replacedUsername,
          channelLogin: roll.session.channelLogin,
          channelDisplayName: roll.session.channelDisplayName,
          placeLabel: this.placeLabel(roll.session.entryMode, roll.session.keywords),
        };
      }),
    };
  }

  private placeLabel(entryMode: string, keywords: unknown): string {
    const list = Array.isArray(keywords)
      ? keywords.filter(
          (item): item is string => typeof item === 'string' && item.trim().length > 0,
        )
      : [];
    if (entryMode === 'channel_points') return 'баллы канала';
    if (entryMode === 'any_message') return 'любое сообщение';
    return list[0] ? `«${list[0]}»` : 'розыгрыш';
  }

  /**
   * Публичный сертификат честности розыгрыша (доступен всем по прямой ссылке /fairness/:giveawayId).
   */
  async getPublicCertificate(
    giveawayId: string,
    opts?: {
      search?: string;
      limit?: number;
      offset?: number;
      viewerTwitchId?: string;
    },
  ): Promise<PublicFairnessCertificate> {
    const cleanId = (giveawayId || '').trim();
    if (!cleanId || cleanId.length > 64) {
      throw new NotFoundException('Сертификат розыгрыша не найден');
    }

    let session = await this.prisma.fairnessSession.findUnique({
      where: { giveawayId: cleanId },
      include: { rolls: { where: { status: 'COMPLETED' }, orderBy: { rollIndex: 'asc' } } },
    });

    // Если это существующий розыгрыш стримера без созданной FairnessSession — инициализируем лениво
    if (!session) {
      const existingGiveaway = await this.prisma.giveaway.findUnique({
        where: { id: cleanId },
      });
      if (existingGiveaway) {
        await this.ensureStreamerSession(cleanId);
        session = await this.prisma.fairnessSession.findUnique({
          where: { giveawayId: cleanId },
          include: { rolls: { where: { status: 'COMPLETED' }, orderBy: { rollIndex: 'asc' } } },
        });
      }
    }

    if (!session) {
      // Проверим активный /draw в Redis на случай если БД была временно недоступна при старте
      const pubgMetaRaw = await this.redis.get(PUBG_KEYS.meta(cleanId));
      if (!pubgMetaRaw) {
        throw new NotFoundException('Сертификат розыгрыша не найден');
      }
      return this.buildLiveRedisPublicCertificate(cleanId, JSON.parse(pubgMetaRaw), opts);
    }

    const limit = Math.min(200, Math.max(1, opts?.limit ?? 100));
    const offset = Math.max(0, opts?.offset ?? 0);
    const search = (opts?.search ?? '').trim();
    const viewerTwitchId = (opts?.viewerTwitchId ?? '').trim();

    const storedEntriesCount = await this.prisma.fairnessEntry.count({
      where: { giveawayId: cleanId },
    });

    let entriesItems: FairnessEntryPublicRow[] = [];
    let entriesTotal = storedEntriesCount;
    let viewerEntry: FairnessEntryPublicRow | null = null;
    let totalParticipants = session.totalParticipants;
    let totalTickets = session.totalTickets;
    let liveParticipantsHash = session.participantsHash;

    if (storedEntriesCount > 0) {
      const whereClause = {
        giveawayId: cleanId,
        ...(search
          ? {
              twitchUsername: {
                contains: search,
                mode: 'insensitive' as const,
              },
            }
          : {}),
      };

      const [rows, filteredCount, viewerRow] = await Promise.all([
        this.prisma.fairnessEntry.findMany({
          where: whereClause,
          orderBy: { ticketFrom: 'asc' },
          skip: offset,
          take: limit,
        }),
        search
          ? this.prisma.fairnessEntry.count({ where: whereClause })
          : Promise.resolve(storedEntriesCount),
        viewerTwitchId
          ? this.prisma.fairnessEntry.findUnique({
              where: {
                giveawayId_twitchUserId: { giveawayId: cleanId, twitchUserId: viewerTwitchId },
              },
            })
          : Promise.resolve(null),
      ]);

      entriesTotal = filteredCount;
      entriesItems = rows.map((r) => this.mapEntryPublic(r));
      viewerEntry = viewerRow ? this.mapEntryPublic(viewerRow) : null;
    } else if (session.source === 'STREAMER') {
      // Активный розыгрыш до первого ролла — строим живой предпросмотр билетов
      const liveParticipants = await this.prisma.participant.findMany({
        where: { giveawayId: cleanId },
        orderBy: [{ entryTimestamp: 'asc' }, { twitchUserId: 'asc' }],
      });
      const eligibleOnly = liveParticipants.filter((p) => p.isEligible);
      const snapshot = buildCanonicalPoolTickets(eligibleOnly);
      totalParticipants = snapshot.totalParticipants;
      totalTickets = snapshot.totalTickets;
      liveParticipantsHash = snapshot.totalParticipants > 0 ? snapshot.participantsHash : null;

      const allMapped: FairnessEntryPublicRow[] = snapshot.entries.map((e) => ({
        twitchUserId: e.twitchUserId,
        username: e.twitchUsername,
        entryWeight: e.entryWeight,
        ticketFrom: e.ticketFrom,
        ticketTo: e.ticketTo,
        entryTimestamp: e.entryTimestamp.toISOString(),
        isEligible: e.isEligible,
        rejectionReason: e.rejectionReason,
      }));

      if (viewerTwitchId) {
        viewerEntry = allMapped.find((e) => e.twitchUserId === viewerTwitchId) ?? null;
      }

      const filtered = search
        ? allMapped.filter((e) => e.username.toLowerCase().includes(search.toLowerCase()))
        : allMapped;
      entriesTotal = filtered.length;
      entriesItems = filtered.slice(offset, offset + limit);
    } else if (session.source === 'PUBLIC_DRAW') {
      const members = await this.redis.smembers(PUBG_KEYS.names(cleanId));
      const joined = await this.joinedTimes(cleanId);
      const parsed = members.map((m) => this.parsePubgMember(m, session!.startedAt, joined));
      const snapshot = buildCanonicalPoolTickets(parsed);
      totalParticipants = snapshot.totalParticipants;
      totalTickets = snapshot.totalTickets;
      liveParticipantsHash = snapshot.totalParticipants > 0 ? snapshot.participantsHash : null;

      const allMapped: FairnessEntryPublicRow[] = snapshot.entries.map((e) => ({
        twitchUserId: e.twitchUserId,
        username: e.twitchUsername,
        entryWeight: e.entryWeight,
        ticketFrom: e.ticketFrom,
        ticketTo: e.ticketTo,
        entryTimestamp: e.entryTimestamp.toISOString(),
        isEligible: true,
        rejectionReason: null,
      }));

      if (viewerTwitchId) {
        viewerEntry = allMapped.find((e) => e.twitchUserId === viewerTwitchId) ?? null;
      }

      const filtered = search
        ? allMapped.filter((e) => e.username.toLowerCase().includes(search.toLowerCase()))
        : allMapped;
      entriesTotal = filtered.length;
      entriesItems = filtered.slice(offset, offset + limit);
    }

    const rollsView = this.mapRollsPublic(session.rolls);
    const painted = await this.paintJoinTimes(session, entriesItems, viewerEntry);
    entriesItems = painted.items;
    viewerEntry = painted.viewer;
    const dbWinners =
      session.source === 'STREAMER'
        ? await this.prisma.winner.findMany({
            where: { giveawayId: cleanId },
            include: { user: { select: { twitchAvatar: true } } },
            orderBy: { wonAt: 'asc' },
          })
        : [];
    const winnersView = this.buildWinnersView(session.source, rollsView, dbWinners);

    const giveawayStatus =
      session.source === 'STREAMER'
        ? ((
            await this.prisma.giveaway.findUnique({
              where: { id: cleanId },
              select: { status: true },
            })
          )?.status ?? session.status)
        : session.status;

    const fairnessSummary: FairnessProofSummary = {
      algorithm: this.resolveSummaryAlgorithm(rollsView),
      serverSeedHash: session.serverSeedHash,
      seedRevealed: session.seedRevealed,
      serverSeed: session.seedRevealed ? session.serverSeed : null,
      seedRevealedAt: session.seedRevealedAt ? session.seedRevealedAt.toISOString() : null,
      participantsHash: liveParticipantsHash ?? null,
      winnersCount: session.winnersCount,
      rolls: rollsView,
      failedAttempts: await this.loadFailedAttempts(cleanId),
      luckBalance: this.luckView(session.luckBalance),
    };

    return {
      giveawayId: session.giveawayId,
      source: session.source as FairnessSourceType,
      title: session.title,
      status: this.normalizeStatus(giveawayStatus),
      startedAt: session.startedAt.toISOString(),
      endedAt: session.endedAt ? session.endedAt.toISOString() : null,
      entryMode: session.entryMode,
      keywords: Array.isArray(session.keywords) ? (session.keywords as string[]) : [],
      winnersCount: session.winnersCount,
      totalParticipants,
      totalTickets,
      channel: {
        channelId: session.channelId,
        login: session.channelLogin,
        displayName: session.channelDisplayName,
        avatar: session.channelAvatar ?? null,
      },
      fairness: fairnessSummary,
      winners: winnersView,
      timestampedAt: session.timestampedAt ? session.timestampedAt.toISOString() : null,
      timestampToken: session.timestampToken ?? null,
      viewerEntry,
      entriesPreview: {
        items: entriesItems,
        total: entriesTotal,
        limit,
        offset,
      },
    };
  }

  /**
   * Полный канонический список билетов пула (до 15 000 записей) для независимого
   * пересчёта SHA-256(participantsPool) прямо в браузере пользователя через Web Crypto API.
   */
  async getPublicPoolForVerification(
    giveawayId: string,
    rollIndex?: number,
  ): Promise<PublicFairnessPoolResponse> {
    const cleanId = (giveawayId || '').trim();
    let session = await this.prisma.fairnessSession.findUnique({
      where: { giveawayId: cleanId },
      include: { rolls: { where: { status: 'COMPLETED' }, orderBy: { rollIndex: 'asc' } } },
    });

    if (!session) {
      const existingGiveaway = await this.prisma.giveaway.findUnique({
        where: { id: cleanId },
      });
      if (existingGiveaway) {
        await this.ensureStreamerSession(cleanId);
        session = await this.prisma.fairnessSession.findUnique({
          where: { giveawayId: cleanId },
          include: { rolls: { where: { status: 'COMPLETED' }, orderBy: { rollIndex: 'asc' } } },
        });
      }
    }

    if (!session) {
      const pubgMetaRaw = await this.redis.get(PUBG_KEYS.meta(cleanId));
      if (!pubgMetaRaw) {
        throw new NotFoundException('Сессия честности не найдена');
      }
      const meta = JSON.parse(pubgMetaRaw) as PublicGiveawayMeta;
      const members = await this.redis.smembers(PUBG_KEYS.names(cleanId));
      const startedAt = new Date(meta.createdAt);
      const joined = await this.joinedTimes(cleanId);
      const snapshot = buildCanonicalPoolTickets(
        members.map((m) => this.parsePubgMember(m, startedAt, joined)),
      );
      const truncatedLive = snapshot.entries.length > MAX_PUBLIC_POOL_EXPORT;
      const sliceLive = truncatedLive
        ? snapshot.entries.slice(0, MAX_PUBLIC_POOL_EXPORT)
        : snapshot.entries;
      return {
        giveawayId: cleanId,
        totalParticipants: snapshot.totalParticipants,
        totalTickets: snapshot.totalTickets,
        participantsHash: snapshot.totalParticipants > 0 ? snapshot.participantsHash : null,
        truncated: truncatedLive,
        entries: sliceLive.map((e) => ({
          twitchUserId: e.twitchUserId,
          username: e.twitchUsername,
          entryWeight: e.entryWeight,
          ticketFrom: e.ticketFrom,
          ticketTo: e.ticketTo,
        })),
      };
    }

    const entries = await this.prisma.fairnessEntry.findMany({
      where: { giveawayId: cleanId },
      orderBy: { ticketFrom: 'asc' },
      take: MAX_PUBLIC_POOL_EXPORT + 1,
    });

    if (entries.length === 0) {
      if (session.source === 'STREAMER') {
        const liveParticipants = await this.prisma.participant.findMany({
          where: { giveawayId: cleanId, isEligible: true },
          orderBy: [{ entryTimestamp: 'asc' }, { twitchUserId: 'asc' }],
        });
        const snapshot =
          (session.status === 'ENDED' || session.status === 'CANCELLED') &&
          liveParticipants.length > 0
            ? await this.snapshotPoolEntriesIfEmpty(cleanId, liveParticipants)
            : buildCanonicalPoolTickets(liveParticipants);
        const truncatedFallback = snapshot.entries.length > MAX_PUBLIC_POOL_EXPORT;
        const sliceFallback = truncatedFallback
          ? snapshot.entries.slice(0, MAX_PUBLIC_POOL_EXPORT)
          : snapshot.entries;
        return {
          giveawayId: cleanId,
          totalParticipants: snapshot.totalParticipants,
          totalTickets: snapshot.totalTickets,
          participantsHash: snapshot.totalParticipants > 0 ? snapshot.participantsHash : null,
          truncated: truncatedFallback,
          entries: sliceFallback.map((e) => ({
            twitchUserId: e.twitchUserId,
            username: e.twitchUsername,
            entryWeight: e.entryWeight,
            ticketFrom: e.ticketFrom,
            ticketTo: e.ticketTo,
          })),
        };
      }

      if (session.source === 'PUBLIC_DRAW') {
        const members = await this.redis.smembers(PUBG_KEYS.names(cleanId));
        const joined = await this.joinedTimes(cleanId);
        const snapshot = buildCanonicalPoolTickets(
          members.map((m) => this.parsePubgMember(m, session!.startedAt, joined)),
        );
        const truncatedPubg = snapshot.entries.length > MAX_PUBLIC_POOL_EXPORT;
        const slicePubg = truncatedPubg
          ? snapshot.entries.slice(0, MAX_PUBLIC_POOL_EXPORT)
          : snapshot.entries;
        return {
          giveawayId: cleanId,
          totalParticipants: snapshot.totalParticipants,
          totalTickets: snapshot.totalTickets,
          participantsHash: snapshot.totalParticipants > 0 ? snapshot.participantsHash : null,
          truncated: truncatedPubg,
          entries: slicePubg.map((e) => ({
            twitchUserId: e.twitchUserId,
            username: e.twitchUsername,
            entryWeight: e.entryWeight,
            ticketFrom: e.ticketFrom,
            ticketTo: e.ticketTo,
          })),
        };
      }
    }

    const truncated = entries.length > MAX_PUBLIC_POOL_EXPORT;
    const slice = truncated ? entries.slice(0, MAX_PUBLIC_POOL_EXPORT) : entries;

    // Если проверяется конкретный бросок rollIndex > 1 (например, реролл или 2-й победитель),
    // исключаем победителей предыдущих бросков и пересобираем билеты точно как в момент броска.
    let targetHash = session.participantsHash ?? null;
    let totalParticipants = session.totalParticipants;
    let totalTickets = session.totalTickets;

    if (rollIndex && rollIndex >= 1 && !truncated) {
      const targetRoll = session.rolls.find((r) => r.rollIndex === rollIndex);
      if (targetRoll) {
        const excludedIds = new Set(
          session.rolls.filter((r) => r.rollIndex < rollIndex).map((r) => r.winnerTwitchUserId),
        );
        let poolSlice = slice.filter((e) => !excludedIds.has(e.twitchUserId));
        // Если после этого броска в активный розыгрыш дописались новые участники
        // (в конец FairnessEntry с бóльшим ticketFrom), отсекаем более поздних по порядку ticketFrom.
        if (poolSlice.length > targetRoll.participantsCount) {
          poolSlice = poolSlice.slice(0, targetRoll.participantsCount);
        }
        const rebuilt = buildCanonicalPoolTickets(
          poolSlice.map((e) => ({
            twitchUserId: e.twitchUserId,
            twitchUsername: e.twitchUsername,
            entryWeight: e.entryWeight,
            entryTimestamp: e.entryTimestamp,
          })),
        );
        targetHash = targetRoll.participantsHash;
        totalParticipants = rebuilt.totalParticipants;
        totalTickets = rebuilt.totalTickets;
        return {
          giveawayId: cleanId,
          totalParticipants,
          totalTickets,
          participantsHash: targetHash,
          truncated: false,
          entries: rebuilt.entries.map((e) => ({
            twitchUserId: e.twitchUserId,
            username: e.twitchUsername,
            entryWeight: e.entryWeight,
            ticketFrom: e.ticketFrom,
            ticketTo: e.ticketTo,
          })),
        };
      }
    }

    const firstRoll = session.rolls[0];
    let returned = slice.map((e) => ({
      twitchUserId: e.twitchUserId,
      username: e.twitchUsername,
      entryWeight: e.entryWeight,
      ticketFrom: e.ticketFrom,
      ticketTo: e.ticketTo,
    }));
    if (
      firstRoll &&
      (!rollIndex || rollIndex === 1) &&
      slice.length === firstRoll.participantsCount
    ) {
      targetHash = firstRoll.participantsHash;
      totalParticipants = firstRoll.participantsCount;
      totalTickets = firstRoll.totalTickets;
    } else if (slice.length > 0 && !truncated) {
      const rebuilt = buildCanonicalPoolTickets(
        slice.map((e) => ({
          twitchUserId: e.twitchUserId,
          twitchUsername: e.twitchUsername,
          entryWeight: e.entryWeight,
          entryTimestamp: e.entryTimestamp,
        })),
      );
      targetHash = rebuilt.participantsHash;
      totalParticipants = rebuilt.totalParticipants;
      totalTickets = rebuilt.totalTickets;
      returned = rebuilt.entries.map((e) => ({
        twitchUserId: e.twitchUserId,
        username: e.twitchUsername,
        entryWeight: e.entryWeight,
        ticketFrom: e.ticketFrom,
        ticketTo: e.ticketTo,
      }));
    }

    return {
      giveawayId: cleanId,
      totalParticipants,
      totalTickets,
      participantsHash: targetHash,
      truncated,
      entries: returned,
    };
  }

  private async buildLiveRedisPublicCertificate(
    giveawayId: string,
    meta: PublicGiveawayMeta & { serverSeedHash?: string },
    opts?: { search?: string; limit?: number; offset?: number },
  ): Promise<PublicFairnessCertificate> {
    const [members, drawRaw] = await Promise.all([
      this.redis.smembers(PUBG_KEYS.names(giveawayId)),
      this.redis.get(PUBG_KEYS.draw(giveawayId)),
    ]);
    const startedAt = new Date(meta.createdAt);
    const joined = await this.joinedTimes(giveawayId);
    const snapshot = buildCanonicalPoolTickets(
      members.map((m) => this.parsePubgMember(m, startedAt, joined)),
    );
    const draw = drawRaw ? (JSON.parse(drawRaw) as PublicGiveawayDrawState) : null;
    const limit = Math.min(200, Math.max(1, opts?.limit ?? 100));
    const offset = Math.max(0, opts?.offset ?? 0);
    const search = (opts?.search ?? '').trim().toLowerCase();
    const filtered = search
      ? snapshot.entries.filter((entry) => entry.twitchUsername.toLowerCase().includes(search))
      : snapshot.entries;
    const page = filtered.slice(offset, offset + limit);

    return {
      giveawayId,
      source: 'PUBLIC_DRAW',
      title: meta.anyMessage
        ? `Отбор в чате @${meta.channelLogin}`
        : `Отбор «${meta.keywords.join(', ') || '+'}» · @${meta.channelLogin}`,
      status: meta.status === 'active' ? 'ACTIVE' : 'ENDED',
      startedAt: startedAt.toISOString(),
      endedAt: meta.endsAt ? new Date(meta.endsAt).toISOString() : null,
      entryMode: meta.anyMessage ? 'any_message' : 'keyword',
      keywords: meta.keywords,
      winnersCount: meta.winnersCount,
      totalParticipants: snapshot.totalParticipants,
      totalTickets: snapshot.totalTickets,
      channel: {
        channelId: meta.channelId,
        login: meta.channelLogin,
        displayName: meta.channelLogin,
        avatar: null,
      },
      fairness: {
        algorithm: FAIRNESS_ALGORITHM_V2,
        serverSeedHash: meta.serverSeedHash ?? '',
        seedRevealed: false,
        serverSeed: null,
        seedRevealedAt: null,
        participantsHash: snapshot.totalParticipants > 0 ? snapshot.participantsHash : null,
        winnersCount: meta.winnersCount,
        rolls: [],
      },
      winners: (draw?.winners ?? []).map((w) => ({
        twitchUserId: w.twitchUserId,
        username: w.username,
        avatar: null,
        status: 'WON',
        rerollReason: null,
        wonAt: new Date(draw?.wonAt ?? Date.now()).toISOString(),
        winningTicket: null,
      })),
      viewerEntry: null,
      entriesPreview: {
        items: page.map((e) => ({
          twitchUserId: e.twitchUserId,
          username: e.twitchUsername,
          entryWeight: e.entryWeight,
          ticketFrom: e.ticketFrom,
          ticketTo: e.ticketTo,
          entryTimestamp: e.entryTimestamp.toISOString(),
          isEligible: true,
          rejectionReason: null,
        })),
        total: filtered.length,
        limit,
        offset,
      },
    };
  }

  private async stampSession(giveawayId: string, payload: string): Promise<void> {
    const existing = await this.prisma.fairnessSession.findUnique({
      where: { giveawayId },
      select: { timestampToken: true },
    });
    if (existing?.timestampToken) return;
    const stamped = await requestFreeTimestamp(payload);
    if (!stamped) return;
    await this.prisma.fairnessSession
      .update({
        where: { giveawayId },
        data: { timestampToken: stamped.token, timestampedAt: stamped.at },
      })
      .catch(() => undefined);
  }

  private async paintJoinTimes(
    session: {
      giveawayId: string;
      channelId: string;
      entryMode: string;
      keywords: unknown;
      startedAt: Date;
      endedAt: Date | null;
    },
    items: FairnessEntryPublicRow[],
    viewer: FairnessEntryPublicRow | null,
  ): Promise<{ items: FairnessEntryPublicRow[]; viewer: FairnessEntryPublicRow | null }> {
    const times = await this.joinedTimes(session.giveawayId);
    const missing = items.map((row) => row.twitchUserId).filter((id) => id && !times.has(id));
    if (missing.length > 0 && session.channelId) {
      const keywords = Array.isArray(session.keywords)
        ? session.keywords.filter(
            (item): item is string => typeof item === 'string' && item.trim().length > 0,
          )
        : [];
      const rows = await this.prisma.chatMessage.findMany({
        where: {
          channelId: session.channelId,
          twitchUserId: { in: missing },
          timestamp: {
            gte: session.startedAt,
            ...(session.endedAt ? { lte: new Date(session.endedAt.getTime() + 60_000) } : {}),
          },
        },
        orderBy: { timestamp: 'asc' },
        select: { twitchUserId: true, message: true, timestamp: true },
      });
      for (const row of rows) {
        if (times.has(row.twitchUserId)) continue;
        if (session.entryMode === 'keyword' && keywords.length > 0) {
          const matched = keywords.some((word) => messageMatchesKeywordAsWhole(word, row.message));
          if (!matched) continue;
        }
        times.set(row.twitchUserId, row.timestamp);
      }
    }
    const paint = (row: FairnessEntryPublicRow): FairnessEntryPublicRow => {
      const at = times.get(row.twitchUserId);
      return at ? { ...row, entryTimestamp: at.toISOString() } : row;
    };
    return { items: items.map(paint), viewer: viewer ? paint(viewer) : viewer };
  }

  private resolveSummaryAlgorithm(rolls: readonly FairnessRollPublicView[]): string {
    if (rolls.length === 0) return FAIRNESS_ALGORITHM_V2;
    return rolls[rolls.length - 1].algorithm || FAIRNESS_ALGORITHM_V1;
  }

  private parseLuckView(raw: unknown): boolean {
    return parseLuckConfig(raw) !== null;
  }

  /** Билеты зрителя в розыгрыше или раздаче — для карточки «твои билеты» */
  async getViewerLuck(giveawayId: string, twitchUserId: string) {
    if (!this.luck) return null;
    const p = await this.prisma.participant
      .findUnique({
        where: { giveawayId_twitchUserId: { giveawayId, twitchUserId } },
        select: { entryWeight: true },
      })
      .catch(() => null);
    return this.luck.preview(giveawayId, twitchUserId, p?.entryWeight ?? 1);
  }

  private luckView(raw: unknown): FairnessLuckBalanceView | null {
    const cfg = parseLuckConfig(raw);
    if (!cfg) return null;
    return {
      version: cfg.version,
      mode: cfg.mode,
      windowHours: cfg.windowHours,
      penaltyPermille: cfg.penaltyPermille,
      bonusPermille: cfg.bonusPermille,
      minPermille: cfg.minPermille,
      maxPermille: cfg.maxPermille,
      ticketUnit: cfg.ticketUnit,
    };
  }

  /** Полный разбор веса участника: события из истории канала + названия розыгрышей для ссылок */
  async getLuckBreakdown(giveawayId: string, twitchUserId: string): Promise<FairnessLuckBreakdown> {
    const [session, entry] = await Promise.all([
      this.prisma.fairnessSession.findUnique({
        where: { giveawayId },
        select: { luckBalance: true },
      }),
      this.prisma.fairnessEntry.findUnique({
        where: { giveawayId_twitchUserId: { giveawayId, twitchUserId } },
      }),
    ]);
    const config = this.luckView(session?.luckBalance);
    if (!config || !entry || entry.luckPermille == null || entry.baseWeight == null) {
      throw new NotFoundException('Для этого участника баланс удачи не применялся');
    }
    const inputs = (entry.luckInputs ?? {}) as { asOf?: number; events?: LuckEvent[] };
    const events = Array.isArray(inputs.events) ? inputs.events : [];
    const titles = new Map(
      (
        await this.prisma.fairnessSession.findMany({
          where: { giveawayId: { in: [...new Set(events.map((e) => e.g))] } },
          select: { giveawayId: true, title: true },
        })
      ).map((s) => [s.giveawayId, s.title]),
    );
    return {
      giveawayId,
      twitchUserId,
      username: entry.twitchUsername,
      config,
      baseWeight: entry.baseWeight,
      factorPermille: entry.luckPermille,
      scoreMilli: entry.luckScoreMilli ?? 0,
      entryWeight: entry.entryWeight,
      asOf: Number(inputs.asOf) || 0,
      events: events.map((e) => ({ ...e, title: titles.get(e.g) ?? null })),
    };
  }

  private mapEntryPublic(r: {
    twitchUserId: string;
    twitchUsername: string;
    entryWeight: number;
    ticketFrom: number;
    ticketTo: number;
    entryTimestamp: Date;
    isEligible: boolean;
    rejectionReason: string | null;
    baseWeight?: number | null;
    luckPermille?: number | null;
    luckScoreMilli?: number | null;
  }): FairnessEntryPublicRow {
    return {
      luck:
        r.luckPermille != null && r.baseWeight != null
          ? {
              baseWeight: r.baseWeight,
              factorPermille: r.luckPermille,
              scoreMilli: r.luckScoreMilli ?? 0,
            }
          : null,
      twitchUserId: r.twitchUserId,
      username: r.twitchUsername,
      entryWeight: r.entryWeight,
      ticketFrom: r.ticketFrom,
      ticketTo: r.ticketTo,
      entryTimestamp: r.entryTimestamp.toISOString(),
      isEligible: r.isEligible,
      rejectionReason: r.rejectionReason ?? null,
    };
  }

  private mapRollsPublic(
    rolls: Array<{
      rollIndex: number;
      algorithm?: string | null;
      participantsCount: number;
      totalTickets: number;
      participantsHash: string;
      drandRound?: number | null;
      drandRandomness?: string | null;
      drandSignature?: string | null;
      drandChainHash?: string | null;
      committedAt?: Date | null;
      commitPayload?: string | null;
      commitStampToken?: string | null;
      commitStampedAt?: Date | null;
      commitStampTsa?: string | null;
      payload: string;
      hmacHex: string;
      sliceHex: string;
      rollDecimal: string;
      winningTicket: number;
      winnerTwitchUserId: string;
      winnerUsername: string;
      winnerTicketFrom: number;
      winnerTicketTo: number;
      winnerWeight: number;
      outcome: string;
      rejectionReason: string | null;
      randomOrgProof?: string | null;
      drawnAt: Date;
    }>,
  ): FairnessRollPublicView[] {
    return rolls.map((r) => {
      const randomOrg = parseRandomOrgProof(r.randomOrgProof);
      const drand =
        r.drandRound != null && r.drandRandomness && r.drandSignature && r.drandChainHash
          ? {
              round: r.drandRound,
              randomness: r.drandRandomness,
              signature: r.drandSignature,
              chainHash: r.drandChainHash,
            }
          : null;
      return {
        rollIndex: r.rollIndex,
        algorithm: r.algorithm || FAIRNESS_ALGORITHM_V1,
        participantsCount: r.participantsCount,
        totalTickets: r.totalTickets,
        participantsHash: r.participantsHash,
        payload: r.payload,
        hmacHex: r.hmacHex,
        sliceHex: r.sliceHex,
        rollDecimal: r.rollDecimal,
        winningTicket: r.winningTicket,
        winnerTwitchUserId: r.winnerTwitchUserId,
        winnerUsername: r.winnerUsername,
        winnerTicketFrom: r.winnerTicketFrom,
        winnerTicketTo: r.winnerTicketTo,
        winnerWeight: r.winnerWeight,
        outcome: (r.outcome as FairnessRollOutcome) || 'WON',
        rejectionReason: r.rejectionReason ?? null,
        drawnAt: r.drawnAt.toISOString(),
        drand,
        commit: this.mapCommit(r),
        randomOrg,
      };
    });
  }

  private mapCommit(r: {
    committedAt?: Date | null;
    commitPayload?: string | null;
    commitStampToken?: string | null;
    commitStampedAt?: Date | null;
    commitStampTsa?: string | null;
  }): FairnessCommitProof | null {
    if (!r.commitPayload) return null;
    return {
      payload: r.commitPayload,
      committedAt: r.committedAt ? r.committedAt.toISOString() : null,
      stampToken: r.commitStampToken ?? null,
      stampedAt: r.commitStampedAt ? r.commitStampedAt.toISOString() : null,
      tsa: r.commitStampTsa ?? null,
    };
  }

  /** Незавершённые попытки бросков: открыто в сертификате, чтобы срыв броска нельзя было скрыть. */
  private async loadFailedAttempts(giveawayId: string): Promise<FairnessFailedAttemptView[]> {
    let rows: Awaited<ReturnType<typeof this.prisma.fairnessRoll.findMany>> = [];
    try {
      rows = await this.prisma.fairnessRoll.findMany({
        where: {
          giveawayId,
          OR: [
            { status: 'FAILED' },
            // Бросок, который идёт прямо сейчас, — не провал; зависший дольше минуты — провал
            { status: 'PENDING', committedAt: { lt: new Date(Date.now() - 60_000) } },
          ],
        },
        orderBy: { rollIndex: 'asc' },
      });
    } catch {
      rows = [];
    }
    return rows.map((r) => ({
      rollIndex: r.rollIndex,
      participantsCount: r.participantsCount,
      totalTickets: r.totalTickets,
      participantsHash: r.participantsHash,
      drandRound: r.drandRound ?? null,
      reason: r.status === 'PENDING' ? 'бросок не завершён' : (r.rejectionReason ?? null),
      commit: this.mapCommit(r),
    }));
  }

  private buildWinnersView(
    source: string,
    rolls: FairnessRollPublicView[],
    dbWinners: Array<{
      id: string;
      twitchUserId: string;
      twitchUsername: string;
      status: 'WON' | 'REROLLED' | 'BLOCKED';
      rerollReason: string | null;
      wonAt: Date;
      user?: { twitchAvatar: string | null } | null;
    }>,
  ): FairnessWinnerView[] {
    if (source === 'STREAMER' && dbWinners.length > 0) {
      return dbWinners.map((w) => {
        const matchingRoll = [...rolls]
          .reverse()
          .find(
            (r) => r.winnerTwitchUserId === w.twitchUserId && r.outcome !== 'REJECTED_BY_RULES',
          );
        return {
          twitchUserId: w.twitchUserId,
          username: w.twitchUsername,
          avatar: w.user?.twitchAvatar ?? null,
          status: w.status,
          rerollReason: w.rerollReason ?? null,
          wonAt: w.wonAt.toISOString(),
          winningTicket: matchingRoll?.winningTicket ?? null,
        };
      });
    }

    return rolls
      .filter((r) => r.outcome !== 'REJECTED_BY_RULES')
      .map((r) => ({
        twitchUserId: r.winnerTwitchUserId,
        username: r.winnerUsername,
        avatar: null,
        status: r.outcome === 'REROLLED' ? 'REROLLED' : r.outcome === 'BLOCKED' ? 'BLOCKED' : 'WON',
        rerollReason: r.rejectionReason ?? null,
        wonAt: r.drawnAt,
        winningTicket: r.winningTicket,
      }));
  }

  private resolveMyOutcome(params: {
    twitchUserId: string;
    isEligible: boolean;
    status: 'ACTIVE' | 'ENDED' | 'CANCELLED';
    winners: FairnessWinnerView[];
    rolls: FairnessRollPublicView[];
  }): { outcome: ViewerParticipationOutcome; rerollReason: string | null } {
    if (!params.isEligible) {
      return { outcome: 'REJECTED_RULES', rerollReason: null };
    }
    const myWin = params.winners.find(
      (w) => w.twitchUserId === params.twitchUserId && w.status === 'WON',
    );
    if (myWin) {
      return { outcome: 'WON', rerollReason: null };
    }
    const myBlocked = params.winners.find(
      (w) => w.twitchUserId === params.twitchUserId && w.status === 'BLOCKED',
    );
    if (myBlocked) {
      return { outcome: 'BLOCKED', rerollReason: null };
    }
    const myRerolled = params.winners.find(
      (w) => w.twitchUserId === params.twitchUserId && w.status === 'REROLLED',
    );
    if (myRerolled) {
      return { outcome: 'REROLLED', rerollReason: myRerolled.rerollReason };
    }
    if (params.status === 'CANCELLED') {
      return { outcome: 'CANCELLED', rerollReason: null };
    }
    const hasActiveWinner =
      params.winners.some((w) => w.status === 'WON') ||
      params.rolls.some((r) => r.outcome === 'WON');
    if (hasActiveWinner || params.status === 'ENDED') {
      return { outcome: 'NOT_SELECTED', rerollReason: null };
    }
    return { outcome: 'PENDING_DRAW', rerollReason: null };
  }

  private normalizeStatus(raw: string): 'ACTIVE' | 'ENDED' | 'CANCELLED' {
    const up = (raw || '').toUpperCase();
    if (up === 'CANCELLED') return 'CANCELLED';
    if (up === 'ENDED') return 'ENDED';
    return 'ACTIVE';
  }
}
