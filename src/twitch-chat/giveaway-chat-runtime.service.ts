import { Injectable } from '@nestjs/common';
import type { Giveaway, GiveawayRule, Streamer } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { GIVEAWAY_CACHE_MAX_SIZE, GIVEAWAY_CACHE_TTL_MS } from './twitch-chat.constants.js';

/** Снимок розыгрыша для обработки чата (как в findUnique + include). */
export type GiveawayChatSnapshot = Giveaway & {
  streamer: Streamer;
  rules: GiveawayRule | null;
};

/**
 * In-memory состояние чата по розыгрышам: активные id по каналу, pending-победители, кеш строки giveaway.
 */
@Injectable()
export class GiveawayChatRuntimeService {
  private readonly activeGiveaways = new Map<string, Set<string>>();
  private readonly pendingWinnersByGiveaway = new Map<string, Set<string>>();
  private readonly giveawayCache = new Map<string, { giveaway: GiveawayChatSnapshot; expiresAt: number }>();

  constructor(private readonly prisma: PrismaService) {}

  async loadActiveGiveaways(): Promise<void> {
    const activeGiveawaysList = await this.prisma.giveaway.findMany({
      where: { status: 'ACTIVE' },
      include: { streamer: true, rules: true },
    });

    for (const giveaway of activeGiveawaysList) {
      this.registerGiveaway(giveaway.id, giveaway.streamer.twitchChannelId);
    }
  }

  getActiveGiveawayIdsForChannel(channelId: string): Set<string> | undefined {
    return this.activeGiveaways.get(channelId);
  }

  registerGiveaway(giveawayId: string, channelId: string): void {
    let set = this.activeGiveaways.get(channelId);
    if (!set) {
      set = new Set<string>();
      this.activeGiveaways.set(channelId, set);
    }
    set.add(giveawayId);
  }

  unregisterGiveaway(giveawayId: string): void {
    for (const [channelId, set] of this.activeGiveaways.entries()) {
      set.delete(giveawayId);
      if (set.size === 0) {
        this.activeGiveaways.delete(channelId);
      }
    }
  }

  async getGiveawayCached(giveawayId: string): Promise<GiveawayChatSnapshot | null> {
    const cached = this.giveawayCache.get(giveawayId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.giveaway;
    }

    this.cleanupGiveawayCache();

    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id: giveawayId },
      include: { streamer: true, rules: true },
    });
    if (giveaway) {
      this.giveawayCache.set(giveawayId, {
        giveaway,
        expiresAt: Date.now() + GIVEAWAY_CACHE_TTL_MS,
      });
    }
    return giveaway;
  }

  invalidateGiveawayCache(giveawayId: string): void {
    this.giveawayCache.delete(giveawayId);
  }

  noteWinnerAwaitingChatResponse(giveawayId: string, twitchUserId: string): void {
    if (!this.pendingWinnersByGiveaway.has(giveawayId)) {
      this.pendingWinnersByGiveaway.set(giveawayId, new Set());
    }
    this.pendingWinnersByGiveaway.get(giveawayId)!.add(twitchUserId);
  }

  forgetWinnerAwaitingChatResponse(giveawayId: string, twitchUserId: string): void {
    this.pendingWinnersByGiveaway.get(giveawayId)?.delete(twitchUserId);
  }

  clearPendingWinnersForGiveaway(giveawayId: string): void {
    this.pendingWinnersByGiveaway.delete(giveawayId);
  }

  isWinnerAwaitingChatResponse(giveawayId: string, twitchUserId: string): boolean {
    return this.pendingWinnersByGiveaway.get(giveawayId)?.has(twitchUserId) ?? false;
  }

  clearAll(): void {
    this.activeGiveaways.clear();
    this.giveawayCache.clear();
    this.pendingWinnersByGiveaway.clear();
  }

  private cleanupGiveawayCache(): void {
    const now = Date.now();

    for (const [id, cached] of this.giveawayCache.entries()) {
      if (cached.expiresAt < now) {
        this.giveawayCache.delete(id);
      }
    }

    if (this.giveawayCache.size > GIVEAWAY_CACHE_MAX_SIZE) {
      const entries = [...this.giveawayCache.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      const toDelete = entries.slice(0, entries.length - GIVEAWAY_CACHE_MAX_SIZE);
      for (const [id] of toDelete) {
        this.giveawayCache.delete(id);
      }
    }
  }
}
