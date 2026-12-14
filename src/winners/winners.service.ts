import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { FairnessService } from '../fairness/fairness.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { StreamerBlockedUsersService } from '../streamer-blocked-users/streamer-blocked-users.service.js';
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
    private blockedUsersService: StreamerBlockedUsersService,
    @Optional() private fairnessService?: FairnessService,
  ) {}

  async create(data: CreateWinnerDto): Promise<Winner> {
    const responseTimeout = new Date();
    responseTimeout.setHours(responseTimeout.getHours() + 24);

    const winnerToken = randomUUID();

    const winner = await this.prisma.winner.create({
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
    await this.invalidateUserStats(data.twitchUserId);
    return winner;
  }

  async findWinnerByToken(
    token: string,
  ): Promise<{ twitchUsername: string; giveawayTitle: string } | null> {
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
      throw new BadRequestException(
        `Message too long (max ${WinnersService.MAX_RESPONSE_MESSAGE_LENGTH} characters)`,
      );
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
    const trimmed = message.trim();
    if (!trimmed) return false;

    const t = new Date(timestamp);
    const timeStr = [t.getHours(), t.getMinutes(), t.getSeconds()]
      .map((n) => n.toString().padStart(2, '0'))
      .join(':');
    const line = `${timeStr} ${username}: ${trimmed}`;
    if (line.length > WinnersService.MAX_RESPONSE_MESSAGE_LENGTH) return false;

    // Атомарный read-modify-write в БД (один UPDATE с CONCAT), иначе два запроса могут
    // прочитать одно и то же responseMessage и последний update теряет строку другого.
    // CTE с LIMIT 1 повторяет прежний findFirst + update по id (одна строка).
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; giveawayId: string; streamerId: string }>
    >`
      WITH picked AS (
        SELECT "id"
        FROM "Winner"
        WHERE "giveawayId" = ${giveawayId}
          AND "twitchUserId" = ${twitchUserId}
          AND "status" = ${WinnerStatus.WON}::"WinnerStatus"
          -- ответ — только сообщения после победы (запас 2 с на разницу часов API и базы)
          AND "wonAt" <= ${new Date(t.getTime() + 2000)}
        ORDER BY "wonAt" DESC
        LIMIT 1
      )
      UPDATE "Winner" w
      SET
        "responseMessage" = CASE
          WHEN w."responseMessage" IS NULL OR w."responseMessage" = '' THEN ${line}
          ELSE w."responseMessage" || E'\n' || ${line}
        END,
        "respondedAt" = ${t},
        "updatedAt" = NOW()
      FROM picked
      WHERE w."id" = picked."id"
        AND (
          CASE
            WHEN w."responseMessage" IS NULL OR w."responseMessage" = '' THEN CHAR_LENGTH(${line})
            ELSE CHAR_LENGTH(w."responseMessage") + 1 + CHAR_LENGTH(${line})
          END
        ) <= ${WinnersService.MAX_RESPONSE_MESSAGE_LENGTH}
      RETURNING w."id", w."giveawayId", w."streamerId"
    `;

    const row = rows[0];
    if (!row) return false;

    await this.redisService.publish(
      'giveaway:*',
      JSON.stringify({
        event: 'winner-responded',
        giveawayId: row.giveawayId,
        streamerId: row.streamerId,
        payload: { winnerId: row.id },
      }),
    );
    return true;
  }

  /** Подтягивает аватарку победителя из Twitch, если в БД пусто. Мутирует объект winner. */
  private async ensureWinnerUserAvatar(winner: {
    twitchUserId: string;
    user: Pick<User, 'id' | 'twitchAvatar'> | null;
  }): Promise<void> {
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

  /**
   * Сообщения победителя в чате — только на канале этого стримера:
   * что человек пишет у других стримеров, сюда не попадает.
   */
  async getWinnerRecentMessages(winnerId: string, limit = 50, streamerId?: string) {
    const winner = await this.findOne(winnerId, streamerId);
    const owner = await this.prisma.streamer.findUnique({
      where: { id: winner.streamerId },
      select: { twitchChannelId: true },
    });
    const channelId = owner?.twitchChannelId;
    if (!channelId) return [];
    const messages = await this.prisma.chatMessage.findMany({
      where: { twitchUserId: winner.twitchUserId, channelId },
      orderBy: { timestamp: 'desc' },
      take: limit,
      select: {
        id: true,
        message: true,
        timestamp: true,
        channelId: true,
        giveawayId: true,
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

  async reroll(
    winnerId: string,
    streamerId?: string,
    reason?: 'COOLDOWN' | 'TWINK' | 'NO_RESPONSE' | 'SUSPICIOUS',
  ): Promise<Winner> {
    const current = await this.findOne(winnerId, streamerId);

    const updated = await this.prisma.winner.update({
      where: { id: winnerId },
      data: {
        status: WinnerStatus.REROLLED,
        rerolledAt: new Date(),
        ...(reason ? { rerollReason: reason } : {}),
      },
    });
    await this.fairnessService?.markRollOutcomeByWinnerId(
      winnerId,
      'REROLLED',
      reason ?? 'NO_RESPONSE',
    );
    await this.invalidateUserStats(current.twitchUserId);
    return updated;
  }

  async block(winnerId: string, streamerId?: string): Promise<Winner> {
    const winner = await this.findOne(winnerId, streamerId);
    const updated = await this.prisma.winner.update({
      where: { id: winnerId },
      data: {
        status: WinnerStatus.BLOCKED,
        blockedAt: new Date(),
      },
    });
    // Помимо пометки текущего победителя — добавляем юзера в глобальный блок-лист
    // стримера, чтобы он не участвовал в БУДУЩИХ розыгрышах. Идемпотентно (upsert).
    await this.blockedUsersService.block(
      winner.streamerId,
      winner.twitchUserId,
      winner.twitchUsername,
      'Заблокирован при выборе победителя',
    );
    await this.fairnessService?.markRollOutcomeByWinnerId(winnerId, 'BLOCKED', 'BLOCKED');
    await this.invalidateUserStats(winner.twitchUserId);
    return updated;
  }

  /** Сбрасывает кэш публичной статистики, чтобы карточка сразу видела новую победу или реролл. */
  private async invalidateUserStats(twitchUserId: string): Promise<void> {
    await this.redisService.incr(`twitch:stats-ver:${twitchUserId}`);
    await this.redisService.del(`twitch:stats:${twitchUserId}:global`);
    await this.redisService.delByPrefix(`twitch:stats:${twitchUserId}:`);
  }

  /** Кулдаун отключён: при создании победителя cooldownUntil не устанавливается. */
  async checkCooldown(_userId: string, _streamerId: string): Promise<boolean> {
    return false;
  }
}
