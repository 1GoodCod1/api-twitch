import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { PUBG_KEYS, PUBG_MEMBER_SEP, type PublicGiveawayDrawState, type PublicGiveawayMeta } from '../public-giveaway/public-giveaway.constants.js';
import {
  FAIRNESS_ALGORITHM,
  buildCanonicalPoolTickets,
  computeProvablyFairRoll,
  findTicketOwner,
  generateServerSeedPair,
  type PoolCandidateInput,
  type TicketedPoolEntry,
} from './fairness-crypto.util.js';
import type {
  FairnessEntryPublicRow,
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
export class FairnessService implements OnModuleInit {
  private readonly logger = new Logger(FairnessService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async onModuleInit(): Promise<void> {
    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID);
    if (isTestEnv) return;

    try {
      await this.ensureTablesExist();
    } catch (err) {
      this.logger.warn(
        `Fairness DDL check skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Идемпотентная гарантия таблиц Provably Fair при старте приложения,
   * чтобы hot-reload / dev-стенды работали даже до ручного prisma migrate deploy.
   */
  private async ensureTablesExist(): Promise<void> {
    await this.prisma.$executeRawUnsafe(`
      DO $$ BEGIN
        CREATE TYPE "FairnessSource" AS ENUM ('STREAMER', 'PUBLIC_DRAW');
      EXCEPTION
        WHEN duplicate_object THEN null;
      END $$;
    `);
    await this.prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "FairnessSession" (
        "giveawayId" TEXT NOT NULL PRIMARY KEY,
        "source" "FairnessSource" NOT NULL DEFAULT 'STREAMER',
        "channelId" TEXT NOT NULL,
        "channelLogin" TEXT NOT NULL,
        "channelDisplayName" TEXT NOT NULL,
        "channelAvatar" TEXT,
        "title" TEXT NOT NULL,
        "entryMode" TEXT NOT NULL DEFAULT 'keyword',
        "keywords" JSONB NOT NULL DEFAULT '[]',
        "winnersCount" INTEGER NOT NULL DEFAULT 1,
        "serverSeed" TEXT NOT NULL,
        "serverSeedHash" TEXT NOT NULL,
        "seedRevealed" BOOLEAN NOT NULL DEFAULT false,
        "seedRevealedAt" TIMESTAMP(3),
        "status" TEXT NOT NULL DEFAULT 'ACTIVE',
        "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "endedAt" TIMESTAMP(3),
        "totalParticipants" INTEGER NOT NULL DEFAULT 0,
        "totalTickets" INTEGER NOT NULL DEFAULT 0,
        "participantsHash" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await this.prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "FairnessRoll" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "giveawayId" TEXT NOT NULL REFERENCES "FairnessSession"("giveawayId") ON DELETE CASCADE,
        "rollIndex" INTEGER NOT NULL,
        "winnerId" TEXT,
        "participantsCount" INTEGER NOT NULL,
        "totalTickets" INTEGER NOT NULL,
        "participantsHash" TEXT NOT NULL,
        "payload" TEXT NOT NULL,
        "hmacHex" TEXT NOT NULL,
        "sliceHex" TEXT NOT NULL,
        "rollDecimal" TEXT NOT NULL,
        "winningTicket" INTEGER NOT NULL,
        "winnerTwitchUserId" TEXT NOT NULL,
        "winnerUsername" TEXT NOT NULL,
        "winnerTicketFrom" INTEGER NOT NULL,
        "winnerTicketTo" INTEGER NOT NULL,
        "winnerWeight" INTEGER NOT NULL DEFAULT 1,
        "outcome" TEXT NOT NULL DEFAULT 'WON',
        "rejectionReason" TEXT,
        "drawnAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "FairnessRoll_giveawayId_rollIndex_key" UNIQUE ("giveawayId", "rollIndex")
      );
    `);
    await this.prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "FairnessEntry" (
        "giveawayId" TEXT NOT NULL REFERENCES "FairnessSession"("giveawayId") ON DELETE CASCADE,
        "twitchUserId" TEXT NOT NULL,
        "twitchUsername" TEXT NOT NULL,
        "entryWeight" INTEGER NOT NULL DEFAULT 1,
        "ticketFrom" INTEGER NOT NULL,
        "ticketTo" INTEGER NOT NULL,
        "entryMessage" TEXT,
        "entryTimestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "isEligible" BOOLEAN NOT NULL DEFAULT true,
        "rejectionReason" BOOLEAN_OR_TEXT_PLACEHOLDER,
        PRIMARY KEY ("giveawayId", "twitchUserId")
      );
    `.replace('BOOLEAN_OR_TEXT_PLACEHOLDER', 'TEXT'));
    await this.prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "FairnessEntry_twitchUserId_entryTimestamp_idx" ON "FairnessEntry"("twitchUserId", "entryTimestamp");`,
    );
    await this.prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "FairnessEntry_giveawayId_ticketFrom_idx" ON "FairnessEntry"("giveawayId", "ticketFrom");`,
    );
    await this.prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "FairnessRoll_giveawayId_idx" ON "FairnessRoll"("giveawayId");`,
    );
    await this.prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "FairnessRoll_winnerId_idx" ON "FairnessRoll"("winnerId");`,
    );
  }

  private extractGiveawayEntryMeta(settingsRaw: unknown): { entryMode: string; keywords: string[] } {
    const s = settingsRaw && typeof settingsRaw === 'object' ? (settingsRaw as Record<string, unknown>) : {};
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
    const channelLogin = (giveaway.streamer.twitchUsername || giveaway.streamer.twitchChannelName || '').toLowerCase();
    const channelDisplayName = giveaway.streamer.twitchChannelName || giveaway.streamer.twitchUsername || channelLogin;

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
        return (
          (await this.prisma.fairnessSession.findUnique({ where: { giveawayId } })) ?? created
        );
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
   * Сохраняет канонические билеты участников в FairnessEntry (идемпотентно на первом снапшоте).
   */
  async snapshotPoolEntriesIfEmpty(
    giveawayId: string,
    candidates: readonly PoolCandidateInput[],
  ): Promise<{ totalParticipants: number; totalTickets: number; participantsHash: string; entries: TicketedPoolEntry[] }> {
    const snapshot = buildCanonicalPoolTickets(candidates);
    const existingCount = await this.prisma.fairnessEntry.count({
      where: { giveawayId },
    });

    if (existingCount === 0 && snapshot.entries.length > 0) {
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

  /**
   * Синхронизирует канонический пул участников для публичного отбора (/draw).
   * Если состав участников изменился или вырос, обновляет FairnessEntry.
   */
  async syncPublicPoolEntries(
    giveawayId: string,
    candidates: readonly PoolCandidateInput[],
  ): Promise<{ totalParticipants: number; totalTickets: number; participantsHash: string; entries: TicketedPoolEntry[] }> {
    const snapshot = buildCanonicalPoolTickets(candidates);
    const existingCount = await this.prisma.fairnessEntry.count({
      where: { giveawayId },
    });

    if ((existingCount === 0 || candidates.length > existingCount) && snapshot.entries.length > 0) {
      if (existingCount > 0) {
        await this.prisma.fairnessEntry.deleteMany({ where: { giveawayId } });
      }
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

  async getRemainingFrozenPool(giveawayId: string): Promise<TicketedPoolEntry[]> {
    const [entries, rolls] = await Promise.all([
      this.prisma.fairnessEntry.findMany({
        where: { giveawayId },
        orderBy: { ticketFrom: 'asc' },
      }),
      this.prisma.fairnessRoll.findMany({
        where: { giveawayId, outcome: 'WON' },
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
   * Выполняет один детерминированный криптографический бросок по активному пулу кандидатов
   * и записывает его в FairnessRoll.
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

    const lastRoll = await this.prisma.fairnessRoll.findFirst({
      where: { giveawayId: params.giveawayId },
      orderBy: { rollIndex: 'desc' },
      select: { rollIndex: true },
    });
    const rollIndex = (lastRoll?.rollIndex ?? 0) + 1;

    const computed = computeProvablyFairRoll(
      params.serverSeed,
      params.giveawayId,
      snapshot.participantsHash,
      rollIndex,
      snapshot.totalTickets,
    );

    const picked = findTicketOwner(snapshot.entries, computed.winningTicket);
    if (!picked) {
      throw new Error(`Winning ticket ${computed.winningTicket} not found in pool`);
    }

    const drawnAt = new Date();
    await this.prisma.fairnessRoll.create({
      data: {
        giveawayId: params.giveawayId,
        rollIndex,
        winnerId: params.winnerId ?? null,
        participantsCount: snapshot.totalParticipants,
        totalTickets: snapshot.totalTickets,
        participantsHash: snapshot.participantsHash,
        payload: computed.payload,
        hmacHex: computed.hmacHex,
        sliceHex: computed.sliceHex,
        rollDecimal: computed.rollDecimal,
        winningTicket: computed.winningTicket,
        winnerTwitchUserId: picked.twitchUserId || picked.twitchUsername.toLowerCase(),
        winnerUsername: picked.twitchUsername,
        winnerTicketFrom: picked.ticketFrom,
        winnerTicketTo: picked.ticketTo,
        winnerWeight: picked.entryWeight,
        outcome: params.outcome,
        rejectionReason: params.rejectionReason ?? null,
        drawnAt,
      },
    });

    await this.prisma.fairnessSession
      .update({
        where: { giveawayId: params.giveawayId },
        data: {
          participantsHash: snapshot.participantsHash,
          ...(params.revealSeed
            ? {
                seedRevealed: true,
                seedRevealedAt: drawnAt,
              }
            : {}),
        },
      })
      .catch(() => undefined);

    return {
      rollIndex,
      picked,
      rollView: {
        rollIndex,
        participantsCount: snapshot.totalParticipants,
        totalTickets: snapshot.totalTickets,
        participantsHash: snapshot.participantsHash,
        payload: computed.payload,
        hmacHex: computed.hmacHex,
        sliceHex: computed.sliceHex,
        rollDecimal: computed.rollDecimal,
        winningTicket: computed.winningTicket,
        winnerTwitchUserId: picked.twitchUserId || picked.twitchUsername.toLowerCase(),
        winnerUsername: picked.twitchUsername,
        winnerTicketFrom: picked.ticketFrom,
        winnerTicketTo: picked.ticketTo,
        winnerWeight: picked.entryWeight,
        outcome: params.outcome,
        rejectionReason: params.rejectionReason ?? null,
        drawnAt: drawnAt.toISOString(),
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
      await this.prisma.fairnessSession
        .update({
          where: { giveawayId },
          data: { seedRevealed: true, seedRevealedAt: new Date() },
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

  async markRollRejectedByRules(giveawayId: string, rollIndex: number, reason?: string | null): Promise<void> {
    await this.prisma.fairnessRoll
      .update({
        where: { giveawayId_rollIndex: { giveawayId, rollIndex } },
        data: { outcome: 'REJECTED_BY_RULES', rejectionReason: reason ?? 'RULES_REJECTED' },
      })
      .catch(() => undefined);
  }

  async markPublicRollsRerolled(giveawayId: string): Promise<void> {
    await this.prisma.fairnessRoll
      .updateMany({
        where: { giveawayId, outcome: 'WON' },
        data: { outcome: 'REROLLED', rejectionReason: 'MANUAL_REROLL' },
      })
      .catch(() => undefined);
  }

  /**
   * Завершает сессию честности, фиксирует билеты (если роллов не было) и раскрывает serverSeed.
   */
  async finalizeStreamerSession(
    giveawayId: string,
    status: 'ENDED' | 'CANCELLED',
  ): Promise<void> {
    try {
      await this.ensureStreamerSession(giveawayId);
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
          seedRevealedAt: new Date(),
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
        const parsed = membersSnapshot.map((m) => this.parsePubgMember(m, session.startedAt));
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

  private parsePubgMember(member: string, startedAt: Date): PoolCandidateInput {
    const sep = member.indexOf(PUBG_MEMBER_SEP);
    if (sep === -1) {
      return {
        twitchUserId: member.toLowerCase(),
        twitchUsername: member,
        entryWeight: 1,
        entryTimestamp: startedAt,
        isEligible: true,
      };
    }
    return {
      twitchUserId: member.slice(0, sep),
      twitchUsername: member.slice(sep + 1),
      entryWeight: 1,
      entryTimestamp: startedAt,
      isEligible: true,
    };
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
              rolls: { orderBy: { rollIndex: 'asc' } },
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
    const streamerWinnersByGiveaway = new Map<string, typeof dbParticipants[number]['giveaway']['winners']>();
    for (const p of dbParticipants) {
      streamerWinnersByGiveaway.set(p.giveawayId, p.giveaway.winners);
    }

    // Если есть завершённые/проведённые сессии STREAMER в FairnessEntry, но зритель не попал в dbParticipants выборку — подгрузим Winner строки
    const missingWinnerGiveawayIds = fairnessEntries
      .filter((fe) => fe.session.source === 'STREAMER' && !streamerWinnersByGiveaway.has(fe.giveawayId))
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
        },
        winners: winnersView,
        fairness: {
          algorithm: FAIRNESS_ALGORITHM,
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
            where: { giveawayId: g.id },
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
      const winChancePercent =
        p.isEligible && totalTickets > 0
          ? Number(((p.entryWeight / totalTickets) * 100).toFixed(4))
          : 0;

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

      const channelLogin = (g.streamer.twitchUsername || g.streamer.twitchChannelName || '').toLowerCase();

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
        },
        winners: winnersView,
        fairness: {
          algorithm: FAIRNESS_ALGORITHM,
          serverSeedHash: session?.serverSeedHash ?? '',
          seedRevealed: session?.seedRevealed ?? false,
          serverSeed: session?.seedRevealed ? session.serverSeed : null,
          seedRevealedAt: session?.seedRevealedAt ? session.seedRevealedAt.toISOString() : null,
          participantsHash: session?.participantsHash ?? (liveSnapshot.totalParticipants > 0 ? liveSnapshot.participantsHash : null),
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
            include: { rolls: { orderBy: { rollIndex: 'asc' } } },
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
            entryMessage: meta.anyMessage ? 'Сообщение в чате' : meta.keywords[0] ?? null,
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
            algorithm: FAIRNESS_ALGORITHM,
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
      include: { rolls: { orderBy: { rollIndex: 'asc' } } },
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
          include: { rolls: { orderBy: { rollIndex: 'asc' } } },
        });
      }
    }

    if (!session) {
      // Проверим активный /draw в Redis на случай если БД была временно недоступна при старте
      const pubgMetaRaw = await this.redis.get(PUBG_KEYS.meta(cleanId));
      if (!pubgMetaRaw) {
        throw new NotFoundException('Сертификат розыгрыша не найден');
      }
      return this.buildLiveRedisPublicCertificate(cleanId, JSON.parse(pubgMetaRaw));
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
        search ? this.prisma.fairnessEntry.count({ where: whereClause }) : Promise.resolve(storedEntriesCount),
        viewerTwitchId
          ? this.prisma.fairnessEntry.findUnique({
              where: { giveawayId_twitchUserId: { giveawayId: cleanId, twitchUserId: viewerTwitchId } },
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
      const parsed = members.map((m) => this.parsePubgMember(m, session!.startedAt));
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
        ? ((await this.prisma.giveaway.findUnique({ where: { id: cleanId }, select: { status: true } }))?.status ??
          session.status)
        : session.status;

    const fairnessSummary: FairnessProofSummary = {
      algorithm: FAIRNESS_ALGORITHM,
      serverSeedHash: session.serverSeedHash,
      seedRevealed: session.seedRevealed,
      serverSeed: session.seedRevealed ? session.serverSeed : null,
      seedRevealedAt: session.seedRevealedAt ? session.seedRevealedAt.toISOString() : null,
      participantsHash: liveParticipantsHash ?? null,
      winnersCount: session.winnersCount,
      rolls: rollsView,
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
      include: { rolls: { orderBy: { rollIndex: 'asc' } } },
    });

    if (!session) {
      const existingGiveaway = await this.prisma.giveaway.findUnique({
        where: { id: cleanId },
      });
      if (existingGiveaway) {
        await this.ensureStreamerSession(cleanId);
        session = await this.prisma.fairnessSession.findUnique({
          where: { giveawayId: cleanId },
          include: { rolls: { orderBy: { rollIndex: 'asc' } } },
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
      const snapshot = buildCanonicalPoolTickets(
        members.map((m) => this.parsePubgMember(m, startedAt)),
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
        const snapshot = buildCanonicalPoolTickets(
          members.map((m) => this.parsePubgMember(m, session!.startedAt)),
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
    let slice = truncated ? entries.slice(0, MAX_PUBLIC_POOL_EXPORT) : entries;

    // Если проверяется конкретный бросок rollIndex > 1 (например, реролл или 2-й победитель),
    // исключаем победителей предыдущих бросков и пересобираем билеты точно как в момент броска.
    let targetHash = session.participantsHash ?? null;
    let totalParticipants = session.totalParticipants;
    let totalTickets = session.totalTickets;

    if (rollIndex && rollIndex > 1 && !truncated) {
      const targetRoll = session.rolls.find((r) => r.rollIndex === rollIndex);
      if (targetRoll) {
        const excludedIds = new Set(
          session.rolls
            .filter((r) => r.rollIndex < rollIndex)
            .map((r) => r.winnerTwitchUserId),
        );
        const rebuilt = buildCanonicalPoolTickets(
          slice
            .filter((e) => !excludedIds.has(e.twitchUserId))
            .map((e) => ({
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
    if (firstRoll && (!rollIndex || rollIndex === 1)) {
      targetHash = firstRoll.participantsHash;
      totalParticipants = firstRoll.participantsCount;
      totalTickets = firstRoll.totalTickets;
    }

    return {
      giveawayId: cleanId,
      totalParticipants,
      totalTickets,
      participantsHash: targetHash,
      truncated,
      entries: slice.map((e) => ({
        twitchUserId: e.twitchUserId,
        username: e.twitchUsername,
        entryWeight: e.entryWeight,
        ticketFrom: e.ticketFrom,
        ticketTo: e.ticketTo,
      })),
    };
  }

  private async buildLiveRedisPublicCertificate(
    giveawayId: string,
    meta: PublicGiveawayMeta & { serverSeedHash?: string },
  ): Promise<PublicFairnessCertificate> {
    const [members, drawRaw] = await Promise.all([
      this.redis.smembers(PUBG_KEYS.names(giveawayId)),
      this.redis.get(PUBG_KEYS.draw(giveawayId)),
    ]);
    const startedAt = new Date(meta.createdAt);
    const snapshot = buildCanonicalPoolTickets(
      members.map((m) => this.parsePubgMember(m, startedAt)),
    );
    const draw = drawRaw ? (JSON.parse(drawRaw) as PublicGiveawayDrawState) : null;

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
        algorithm: FAIRNESS_ALGORITHM,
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
        items: snapshot.entries.slice(0, 100).map((e) => ({
          twitchUserId: e.twitchUserId,
          username: e.twitchUsername,
          entryWeight: e.entryWeight,
          ticketFrom: e.ticketFrom,
          ticketTo: e.ticketTo,
          entryTimestamp: e.entryTimestamp.toISOString(),
          isEligible: true,
          rejectionReason: null,
        })),
        total: snapshot.totalParticipants,
        limit: 100,
        offset: 0,
      },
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
  }): FairnessEntryPublicRow {
    return {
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
      participantsCount: number;
      totalTickets: number;
      participantsHash: string;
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
      drawnAt: Date;
    }>,
  ): FairnessRollPublicView[] {
    return rolls.map((r) => ({
      rollIndex: r.rollIndex,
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
          .find((r) => r.winnerTwitchUserId === w.twitchUserId && r.outcome !== 'REJECTED_BY_RULES');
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
    const myWin = params.winners.find((w) => w.twitchUserId === params.twitchUserId && w.status === 'WON');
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
    const hasActiveWinner = params.winners.some((w) => w.status === 'WON') || params.rolls.some((r) => r.outcome === 'WON');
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
