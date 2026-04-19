import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { TwitchService } from '../twitch/twitch.service';
import { Winner, WinnerStatus, type User } from '@prisma/client';
import { randomUUID } from 'crypto';

export interface CreateWinnerDto {
  giveawayId: string;
  userId: string;
  streamerId: string;
  twitchUserId: string;
  twitchUsername: string;
}

@Injectable()
export class WinnersService {
  constructor(
    private prisma: PrismaService,
    private redisService: RedisService,
    private twitchService: TwitchService,
  ) {}

  async create(data: CreateWinnerDto): Promise<Winner> {
    const responseTimeout = new Date();
    responseTimeout.setHours(responseTimeout.getHours() + 24);

    const winnerToken = randomUUID();

    return this.prisma.winner.create({
      data: {
        ...data,
        status: WinnerStatus.WON,
        responseTimeout,
        winnerToken,
      },
      include: {
        user: true,
        streamer: true,
        giveaway: true,
      },
    });
  }

  async findWinnerByToken(token: string): Promise<{ twitchUsername: string; giveawayTitle: string } | null> {
    const winner = await this.prisma.winner.findUnique({
      where: { winnerToken: token, status: WinnerStatus.WON },
      include: { giveaway: true },
    });
    if (!winner) return null;
    return {
      twitchUsername: winner.twitchUsername,
      giveawayTitle: winner.giveaway?.title || 'Розыгрыш',
    };
  }

  private static readonly MAX_RESPONSE_MESSAGE_LENGTH = 10000;

  async respondByToken(token: string, message: string): Promise<{ success: boolean }> {
    if (message.length > WinnersService.MAX_RESPONSE_MESSAGE_LENGTH) {
      throw new BadRequestException(`Message too long (max ${WinnersService.MAX_RESPONSE_MESSAGE_LENGTH} characters)`);
    }
    const winner = await this.prisma.winner.findUnique({
      where: { winnerToken: token, status: WinnerStatus.WON },
    });
    if (!winner) {
      throw new NotFoundException('Winner not found or link expired');
    }
    if (winner.responseMessage) {
      throw new BadRequestException('You have already responded');
    }
    await this.prisma.winner.update({
      where: { id: winner.id },
      data: { responseMessage: message, respondedAt: new Date() },
    });

    // Realtime: уведомить дашборд стримера (streamerId чтобы сокет в комнате streamer:* получил событие)
    await this.redisService.publish(
      'giveaway:*',
      JSON.stringify({
        event: 'winner-responded',
        giveawayId: winner.giveawayId,
        streamerId: winner.streamerId,
        payload: { winnerId: winner.id },
      }),
    );

    return { success: true };
  }

  /**
   * Ответ победителя из чата Twitch: каждое сообщение дописывается в формате "HH:mm:ss nickname : сообщение".
   * Возвращает true, если сообщение было сохранено.
   */
  async respondByChatMessage(
    giveawayId: string,
    twitchUserId: string,
    message: string,
    username: string,
    timestamp: Date = new Date(),
  ): Promise<boolean> {
    const winner = await this.prisma.winner.findFirst({
      where: {
        giveawayId,
        twitchUserId,
        status: WinnerStatus.WON,
      },
    });
    if (!winner) return false;

    const trimmed = message.trim();
    if (!trimmed) return false;

    const t = new Date(timestamp);
    const timeStr = [
      t.getHours(),
      t.getMinutes(),
      t.getSeconds(),
    ]
      .map((n) => n.toString().padStart(2, '0'))
      .join(':');
    const line = `${timeStr} ${username}: ${trimmed}`;
    const newResponse = winner.responseMessage ? `${winner.responseMessage}\n${line}` : line;
    if (newResponse.length > WinnersService.MAX_RESPONSE_MESSAGE_LENGTH) return false;

    await this.prisma.winner.update({
      where: { id: winner.id },
      data: { responseMessage: newResponse, respondedAt: new Date() },
    });

    await this.redisService.publish(
      'giveaway:*',
      JSON.stringify({
        event: 'winner-responded',
        giveawayId: winner.giveawayId,
        streamerId: winner.streamerId,
        payload: { winnerId: winner.id },
      }),
    );
    return true;
  }

  /** Подтягивает аватарку победителя из Twitch, если в БД пусто. Мутирует объект winner. */
  private async ensureWinnerUserAvatar(
    winner: { twitchUserId: string; user: Pick<User, 'id' | 'twitchAvatar'> | null },
  ): Promise<void> {
    if (!winner?.user?.id || winner.user.twitchAvatar) return;
    if (!winner.twitchUserId) return;
    const avatarUrl = await this.twitchService.getProfileImageUrlByUserId(winner.twitchUserId);
    if (!avatarUrl) return;
    await this.prisma.user.update({
      where: { id: winner.user.id },
      data: { twitchAvatar: avatarUrl },
    });
    winner.user.twitchAvatar = avatarUrl;
  }

  async findAll(streamerId?: string): Promise<Winner[]> {
    const winners = await this.prisma.winner.findMany({
      where: {
        ...(streamerId && { streamerId }),
      },
      include: {
        user: true,
        streamer: {
          include: { user: true },
        },
        giveaway: true,
        aiAnalysis: true,
      },
      orderBy: {
        wonAt: 'desc',
      },
    });
    await Promise.all(winners.map((w) => this.ensureWinnerUserAvatar(w)));
    return winners;
  }

  async findOne(id: string, streamerId?: string): Promise<Winner> {
    const winner = await this.prisma.winner.findUnique({
      where: { id },
      include: {
        user: true,
        streamer: {
          include: { user: true },
        },
        giveaway: true,
        aiAnalysis: true,
        notes: {
          include: {
            streamer: true,
            user: true,
          },
          orderBy: {
            createdAt: 'desc',
          },
        },
      },
    });

    if (!winner) {
      throw new NotFoundException(`Winner with ID ${id} not found`);
    }
    if (streamerId != null && winner.streamerId !== streamerId) {
      throw new ForbiddenException('You do not have access to this winner');
    }

    await this.ensureWinnerUserAvatar(winner);
    return winner;
  }

  /** Последние сообщения от победителя в чате (по userId) */
  async getWinnerRecentMessages(winnerId: string, limit = 50, streamerId?: string) {
    const winner = await this.findOne(winnerId, streamerId);
    const messages = await this.prisma.chatMessage.findMany({
      where: { userId: winner.userId },
      orderBy: { timestamp: 'desc' },
      take: limit,
      select: {
        id: true,
        message: true,
        timestamp: true,
        channelId: true,
      },
    });
    return messages;
  }

  async findByGiveaway(giveawayId: string, streamerId?: string): Promise<Winner | null> {
    const where: { giveawayId: string; streamerId?: string } = { giveawayId };
    if (streamerId != null) where.streamerId = streamerId;
    const winner = await this.prisma.winner.findFirst({
      where,
      include: {
        user: true,
        streamer: true,
        giveaway: true,
        aiAnalysis: true,
      },
      orderBy: {
        wonAt: 'desc',
      },
    });
    if (winner) await this.ensureWinnerUserAvatar(winner);
    return winner;
  }

  async getWinnerHistory(userId: string, streamerId?: string): Promise<Winner[]> {
    const where: { userId: string; status: typeof WinnerStatus.WON; streamerId?: string } = {
      userId,
      status: WinnerStatus.WON,
    };
    if (streamerId != null) where.streamerId = streamerId;
    return this.prisma.winner.findMany({
      where,
      include: {
        streamer: {
          include: { user: true },
        },
        giveaway: true,
      },
      orderBy: {
        wonAt: 'desc',
      },
    });
  }

  async reroll(winnerId: string, streamerId?: string): Promise<Winner> {
    const winner = await this.findOne(winnerId, streamerId);

    return this.prisma.winner.update({
      where: { id: winnerId },
      data: {
        status: WinnerStatus.REROLLED,
        rerolledAt: new Date(),
      },
    });
  }

  async block(winnerId: string, streamerId?: string): Promise<Winner> {
    await this.findOne(winnerId, streamerId);
    return this.prisma.winner.update({
      where: { id: winnerId },
      data: {
        status: WinnerStatus.BLOCKED,
        blockedAt: new Date(),
      },
    });
  }

  /** Кулдаун отключён: при создании победителя cooldownUntil не устанавливается. */
  async checkCooldown(_userId: string, _streamerId: string): Promise<boolean> {
    return false;
  }
}
