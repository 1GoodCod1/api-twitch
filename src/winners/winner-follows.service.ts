import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';

export type WinnerFollowRow = {
  broadcasterId: string;
  broadcasterName: string;
  broadcasterLogin: string;
  followedAt: string;
  profileImageUrl?: string | null;
  followerTotal?: number;
  live?: null | {
    viewerCount: number;
    title: string;
    startedAt: string;
    gameName?: string;
  };
};

export type WinnerFollowsResult =
  | {
      available: false;
      reason: 'not_registered' | 'no_token' | 'no_scope' | 'fetch_failed';
      message: string;
    }
  | {
      available: true;
      follows: WinnerFollowRow[];
      total: number;
    };

@Injectable()
export class WinnerFollowsService {
  constructor(
    private prisma: PrismaService,
    private twitchService: TwitchService,
    private cryptoService: CryptoService,
  ) {}

  async getFollowsForWinner(winnerId: string, streamerId: string): Promise<WinnerFollowsResult> {
    const winner = await this.prisma.winner.findFirst({
      where: { id: winnerId, streamerId },
      include: { user: true },
    });

    if (!winner) {
      return {
        available: false,
        reason: 'not_registered',
        message: 'Победитель не найден.',
      };
    }

    const user = winner.user;

    if (!user || !user.accessToken) {
      return {
        available: false,
        reason: 'not_registered',
        message: 'Этот пользователь ещё не авторизовался на платформе. Как только он войдёт через Twitch — здесь появится список его подписок.',
      };
    }

    const scopes = user.scopes ?? '';
    if (!scopes.includes('user:read:follows')) {
      return {
        available: false,
        reason: 'no_scope',
        message: 'Пользователь авторизован, но не предоставил доступ к списку подписок.',
      };
    }

    try {
      const accessToken = this.cryptoService.decrypt(user.accessToken);
      const follows = await this.twitchService.getFollowings(user.twitchUserId, accessToken);
      const ids = [...new Set(follows.map((f) => f.broadcasterId))];
      const [cardMap, followerTotals] = await Promise.all([
        this.twitchService.getFollowedChannelCardData(ids, accessToken),
        this.twitchService.getChannelFollowerTotalsBestEffort(ids),
      ]);

      const enriched: WinnerFollowRow[] = follows.map((f) => {
        const card = cardMap.get(f.broadcasterId);
        const followerTotal = followerTotals.get(f.broadcasterId);
        const avatar = (card?.profileImageUrl || '').trim();
        const row: WinnerFollowRow = {
          broadcasterId: f.broadcasterId,
          broadcasterName: f.broadcasterName,
          broadcasterLogin: f.broadcasterLogin,
          followedAt: f.followedAt,
          profileImageUrl: avatar || null,
          live: card?.live ?? null,
        };
        if (followerTotal !== undefined) row.followerTotal = followerTotal;
        return row;
      });

      return {
        available: true,
        follows: enriched,
        total: enriched.length,
      };
    } catch {
      return {
        available: false,
        reason: 'fetch_failed',
        message: 'Не удалось получить список отслеживаемых каналов из Twitch.',
      };
    }
  }
}
