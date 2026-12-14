import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  MessageBody,
  ConnectedSocket,
  OnGatewayInit,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { RedisService } from '../redis/redis.service.js';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../auth/auth.service.js';
import { STREAMER_SESSION_COOKIE } from '../auth/constants.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ParticipantsService } from '../participants/participants.service.js';
import { GIVEAWAY_REDIS_CHANNELS } from '../twitch-chat/giveaway-redis.constants.js';
import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Giveaway, Winner } from '@prisma/client';
import type {
  ParticipantJoinedPayload,
  StreamerChatMessagePayload,
} from './websocket-events.types.js';

// Константы для батчинга WebSocket уведомлений
const PARTICIPANT_BATCH_INTERVAL_MS = 500; // 500ms батчинг
const PARTICIPANT_BATCH_MAX = 50; // Максимум 50 участников в одном батче

function resolveWsCorsOrigin(): string | string[] {
  const raw = (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || '').trim();
  const origins = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (origins.length > 0) return origins.length === 1 ? origins[0] : origins;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'WebsocketGateway: FRONTEND_URL/CORS_ORIGINS обязательно в production (отказ от permissive CORS)',
    );
  }
  return 'http://localhost:3001';
}

@WebSocketGateway({
  cors: {
    origin: resolveWsCorsOrigin(),
    credentials: true,
  },
  namespace: '/giveaways',
})
export class WebsocketGateway
  implements OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit, OnModuleInit, OnModuleDestroy
{
  @WebSocketServer()
  server!: Server;

  private logger = new Logger(WebsocketGateway.name);

  // Буфер для батчинга participant-joined событий
  private participantJoinedBuffer: Map<string, ParticipantJoinedPayload[]> = new Map();
  private participantBatchTimer: ReturnType<typeof setInterval> | null = null;

  /** Сохраняем ссылки на колбэки Redis подписок для корректной отписки */
  private giveawayWildcardCallback?: (message: string) => void;
  private giveawayEventsCallback?: (message: string) => void;

  constructor(
    private redisService: RedisService,
    private jwtService: JwtService,
    private authService: AuthService,
    private prisma: PrismaService,
    private participantsService: ParticipantsService,
  ) {}

  async afterInit(_server: Server) {
    this.logger.log('WebSocket Gateway initialized');
    // Запускаем таймер для батчинга
    this.participantBatchTimer = setInterval(
      () => this.flushParticipantJoinedBuffer(),
      PARTICIPANT_BATCH_INTERVAL_MS,
    );
  }

  async onModuleDestroy() {
    if (this.participantBatchTimer) {
      clearInterval(this.participantBatchTimer);
      this.participantBatchTimer = null;
    }
    this.flushParticipantJoinedBuffer();

    if (this.giveawayWildcardCallback) {
      await this.redisService.unsubscribe(
        GIVEAWAY_REDIS_CHANNELS.wildcard,
        this.giveawayWildcardCallback,
      );
      this.giveawayWildcardCallback = undefined;
    }
    if (this.giveawayEventsCallback) {
      await this.redisService.unsubscribe(
        GIVEAWAY_REDIS_CHANNELS.events,
        this.giveawayEventsCallback,
      );
      this.giveawayEventsCallback = undefined;
    }

    // Очищаем буфер
    this.participantJoinedBuffer.clear();
  }

  private getTokenFromHandshake(client: Socket): string | undefined {
    const cookieHeader = client.handshake.headers.cookie;
    if (!cookieHeader) return client.handshake.auth?.token as string | undefined;
    const match = cookieHeader
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(`${STREAMER_SESSION_COOKIE}=`));
    return match
      ? decodeURIComponent(match.split('=')[1]?.trim() || '')
      : (client.handshake.auth?.token as string | undefined);
  }

  async handleConnection(client: Socket) {
    const token = this.getTokenFromHandshake(client);
    if (!token) {
      this.logger.warn(`Client ${client.id} connected without token`);
      client.disconnect();
      return;
    }
    try {
      const payload = this.jwtService.verify(token);
      const streamer = await this.authService.validateJwtPayload(payload);
      (client as Socket & { data: { streamerId?: string } }).data = { streamerId: streamer.id };
      client.join(`streamer:${streamer.id}`);
      this.logger.log(`Client connected: ${client.id} (streamer ${streamer.id})`);
    } catch {
      this.logger.warn(`Client ${client.id} invalid token`);
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('join-giveaway')
  async handleJoinGiveaway(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { giveawayId: string },
  ) {
    const streamerId = (client as Socket & { data: { streamerId?: string } }).data?.streamerId;
    if (!streamerId || !data?.giveawayId) {
      client.emit('error', { message: 'Unauthorized or invalid giveawayId' });
      return;
    }
    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id: data.giveawayId },
      select: { streamerId: true },
    });
    if (!giveaway || giveaway.streamerId !== streamerId) {
      client.emit('error', { message: 'Access denied to this giveaway' });
      return;
    }
    const room = `giveaway:${data.giveawayId}`;
    client.join(room);
    this.logger.log(`Client ${client.id} joined room ${room}`);
    client.emit('joined', { room });

    // Счётчики из Redis (+ fallback к БД): eligible — в пуле жеребьёвки, joined — все вошедшие.
    const eligible = await this.participantsService.getOrInitEligibleCount(data.giveawayId);
    const joined = await this.participantsService.getOrInitJoinedCount(data.giveawayId);
    const rejected = await this.participantsService.getRejectedCount(data.giveawayId);
    client.emit('participant-count', { count: eligible, eligible, joined, rejected });

    // Последние N сообщений; статус Участвует/Не участвует — только по userId из этих сообщений (не все 50k участников)
    const TAKE_CHAT_HISTORY = 100;
    const chatRowsDesc = await this.prisma.chatMessage.findMany({
      where: { giveawayId: data.giveawayId },
      orderBy: { timestamp: 'desc' },
      take: TAKE_CHAT_HISTORY,
      select: {
        userId: true,
        twitchUsername: true,
        message: true,
        timestamp: true,
      },
    });
    const chatRows = chatRowsDesc.slice().reverse();
    const userIds = [...new Set(chatRows.map((m) => m.userId))];
    const participants =
      userIds.length > 0
        ? await this.prisma.participant.findMany({
            where: { giveawayId: data.giveawayId, userId: { in: userIds } },
            select: { userId: true, isEligible: true },
          })
        : [];
    const participantByUserId = new Map(participants.map((p) => [p.userId, p.isEligible]));
    client.emit('chat-history', {
      messages: chatRows.map((m) => {
        const isEligible = participantByUserId.get(m.userId);
        const isParticipant = participantByUserId.has(m.userId);
        return {
          userId: m.userId,
          username: m.twitchUsername,
          message: m.message,
          timestamp: m.timestamp,
          alreadyParticipated: isParticipant,
          eligible: isParticipant ? (isEligible ?? false) : undefined,
        };
      }),
    });
  }

  @SubscribeMessage('leave-giveaway')
  handleLeaveGiveaway(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { giveawayId: string },
  ) {
    const room = `giveaway:${data.giveawayId}`;
    client.leave(room);
    this.logger.log(`Client ${client.id} left room ${room}`);
    client.emit('left', { room });
  }

  /** Единый чат: подписка на все активные розыгрыши стримера (одна комната, один поток сообщений). */
  @SubscribeMessage('join-streamer-chat')
  async handleJoinStreamerChat(@ConnectedSocket() client: Socket) {
    const streamerId = (client as Socket & { data: { streamerId?: string } }).data?.streamerId;
    if (!streamerId) {
      client.emit('error', { message: 'Unauthorized' });
      return;
    }
    const room = `streamer:${streamerId}`;
    client.join(room);
    this.logger.log(`Client ${client.id} joined streamer chat ${room}`);
    client.emit('joined', { room });

    const activeGiveaways = await this.prisma.giveaway.findMany({
      where: { streamerId, status: 'ACTIVE' },
      select: { id: true },
    });
    const giveawayIds = activeGiveaways.map((g) => g.id);

    await Promise.all(
      giveawayIds.map(async (gid) => {
        const eligible = await this.participantsService.getOrInitEligibleCount(gid);
        const joined = await this.participantsService.getOrInitJoinedCount(gid);
        const rejected = await this.participantsService.getRejectedCount(gid);
        client.emit('participant-count', {
          giveawayId: gid,
          count: eligible,
          eligible,
          joined,
          rejected,
        });
      }),
    );

    const TAKE_PER_GIVEAWAY = 50;
    const rowChunks = await Promise.all(
      giveawayIds.map((gid) =>
        this.prisma.chatMessage
          .findMany({
            where: { giveawayId: gid },
            orderBy: { timestamp: 'desc' },
            take: TAKE_PER_GIVEAWAY,
            select: {
              userId: true,
              twitchUserId: true,
              twitchUsername: true,
              message: true,
              timestamp: true,
            },
          })
          .then((rows) => rows.map((r) => ({ ...r, giveawayId: gid }))),
      ),
    );
    const allRows: {
      giveawayId: string;
      userId: string;
      twitchUserId: string;
      twitchUsername: string;
      message: string;
      timestamp: Date;
    }[] = rowChunks.flat();
    allRows.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    // Дедупликация: одно и то же сообщение в БД есть по разу на каждый розыгрыш — в едином чате показываем один раз.
    // Ключ по (userId, message, секунда): чтобы не дублировать при разных миллисекундах записи для разных розыгрышей.
    const dedupeKey = (m: { userId: string; message: string; timestamp: Date }) =>
      `${m.userId}\n${m.message}\n${Math.floor(new Date(m.timestamp).getTime() / 1000)}`;
    const byKey = new Map<string, { row: (typeof allRows)[0]; giveawayIds: string[] }>();
    for (const m of allRows) {
      const key = dedupeKey(m);
      const existing = byKey.get(key);
      if (existing) {
        existing.giveawayIds.push(m.giveawayId);
      } else {
        byKey.set(key, { row: m, giveawayIds: [m.giveawayId] });
      }
    }
    const uniqueMessages = [...byKey.values()].sort(
      (a, b) => new Date(a.row.timestamp).getTime() - new Date(b.row.timestamp).getTime(),
    );

    const userIds = [...new Set(uniqueMessages.map((u) => u.row.userId))];
    const participantsByGiveaway = new Map<string, Map<string, boolean>>();
    for (const gid of giveawayIds) {
      participantsByGiveaway.set(gid, new Map());
    }
    if (userIds.length > 0 && giveawayIds.length > 0) {
      const parts = await this.prisma.participant.findMany({
        where: { giveawayId: { in: giveawayIds }, userId: { in: userIds } },
        select: { giveawayId: true, userId: true, isEligible: true },
      });
      for (const p of parts) {
        participantsByGiveaway.get(p.giveawayId)?.set(p.userId, p.isEligible);
      }
    }
    // Кто не прошёл правила — причина по каждому розыгрышу (иначе после перезагрузки она пропадала)
    const twitchIds = [...new Set(uniqueMessages.map((u) => u.row.twitchUserId))];
    const reasonsByGiveaway = new Map(
      await Promise.all(
        giveawayIds.map(
          async (gid) =>
            [gid, await this.participantsService.getRejectedReasons(gid, twitchIds)] as const,
        ),
      ),
    );
    client.emit('chat-history', {
      messages: uniqueMessages.map(({ row, giveawayIds: gids }) => {
        const eligible = gids.some((gid) => participantsByGiveaway.get(gid)?.get(row.userId));
        const alreadyParticipated = gids.some((gid) =>
          participantsByGiveaway.get(gid)?.has(row.userId),
        );
        const rejections = alreadyParticipated
          ? []
          : giveawayIds
              .map((gid) => ({
                giveawayId: gid,
                reason: reasonsByGiveaway.get(gid)?.get(row.twitchUserId),
              }))
              .filter((r): r is { giveawayId: string; reason: string } => !!r.reason);
        return {
          userId: row.userId,
          username: row.twitchUsername,
          message: row.message,
          timestamp: row.timestamp,
          alreadyParticipated,
          eligible: alreadyParticipated ? eligible : rejections.length ? false : undefined,
          ...(rejections.length ? { rejections } : {}),
        };
      }),
    });
  }

  @SubscribeMessage('leave-streamer-chat')
  handleLeaveStreamerChat(@ConnectedSocket() client: Socket) {
    const streamerId = (client as Socket & { data: { streamerId?: string } }).data?.streamerId;
    if (streamerId) {
      client.leave(`streamer:${streamerId}`);
      client.emit('left', { room: `streamer:${streamerId}` });
    }
  }

  /**
   * Добавляет участника в буфер для батчинга
   * Вместо мгновенной отправки, накапливаем и отправляем батчами
   */
  emitParticipantJoined(giveawayId: string, participant: ParticipantJoinedPayload) {
    if (!this.participantJoinedBuffer.has(giveawayId)) {
      this.participantJoinedBuffer.set(giveawayId, []);
    }
    this.participantJoinedBuffer.get(giveawayId)!.push(participant);

    if (this.participantJoinedBuffer.get(giveawayId)!.length >= PARTICIPANT_BATCH_MAX) {
      this.flushParticipantJoinedBufferForGiveaway(giveawayId);
    }
  }

  /**
   * Сброс буфера участников для всех розыгрышей
   */
  private flushParticipantJoinedBuffer(): void {
    for (const giveawayId of this.participantJoinedBuffer.keys()) {
      this.flushParticipantJoinedBufferForGiveaway(giveawayId);
    }
  }

  /**
   * Сброс буфера участников для конкретного розыгрыша
   */
  private flushParticipantJoinedBufferForGiveaway(giveawayId: string): void {
    const participants = this.participantJoinedBuffer.get(giveawayId);
    if (!participants || participants.length === 0) return;
    this.participantJoinedBuffer.set(giveawayId, []);
    if (participants.length === 1) {
      this.server.to(`giveaway:${giveawayId}`).emit('participant-joined', participants[0]);
    } else {
      this.server.to(`giveaway:${giveawayId}`).emit('participants-joined-batch', {
        participants,
        count: participants.length,
      });
    }

    this.logger.debug(`Flushed ${participants.length} participants for giveaway ${giveawayId}`);
  }

  emitParticipantCount(
    giveawayId: string,
    counts: { eligible: number; joined: number; rejected?: number },
    streamerId?: string,
  ) {
    const { eligible, joined, rejected } = counts;
    const body = {
      count: eligible,
      eligible,
      joined,
      ...(typeof rejected === 'number' ? { rejected } : {}),
    };
    this.server.to(`giveaway:${giveawayId}`).emit('participant-count', body);
    if (streamerId) {
      this.server.to(`streamer:${streamerId}`).emit('participant-count', { giveawayId, ...body });
    }
  }

  emitGiveawayStarted(giveawayId: string, giveaway: Giveaway | Record<string, unknown>) {
    this.server.to(`giveaway:${giveawayId}`).emit('giveaway-started', giveaway);
  }

  emitGiveawayEnded(
    giveawayId: string,
    giveaway: Giveaway | Record<string, unknown>,
    streamerId?: string,
  ) {
    this.server.to(`giveaway:${giveawayId}`).emit('giveaway-ended', giveaway);
    if (streamerId) {
      this.server.to(`streamer:${streamerId}`).emit('giveaway-ended', giveaway);
    }
  }

  emitWinnerSelected(giveawayId: string, winner: Winner | Record<string, unknown>) {
    this.server.to(`giveaway:${giveawayId}`).emit('winner-selected', winner);
  }

  emitChatMessage(giveawayId: string, chatData: StreamerChatMessagePayload, streamerId?: string) {
    this.server.to(`giveaway:${giveawayId}`).emit('chat-message', chatData);
    if (streamerId) {
      this.server.to(`streamer:${streamerId}`).emit('chat-message', { ...chatData, giveawayId });
    }
  }
  emitChatMessageToStreamerOnly(streamerId: string, chatData: StreamerChatMessagePayload) {
    this.server.to(`streamer:${streamerId}`).emit('chat-message', chatData);
  }

  emitWinnerResponded(giveawayId: string, payload: { winnerId: string }, streamerId?: string) {
    this.server.to(`giveaway:${giveawayId}`).emit('winner-responded', payload);
    if (streamerId) {
      this.server.to(`streamer:${streamerId}`).emit('winner-responded', payload);
    }
  }

  private handleRedisMessage(message: string) {
    if (!this.server) return;
    try {
      const data = JSON.parse(message) as {
        event?: string;
        giveawayId?: string;
        payload?: unknown;
        streamerId?: string;
      };
      const { event, giveawayId, payload } = data;
      if (event === 'assistant-updated' && data.streamerId) {
        this.server.to(`streamer:${data.streamerId}`).emit('assistant-updated', payload ?? {});
        return;
      }
      if (event === 'deposits-updated' && data.streamerId) {
        this.server.to(`streamer:${data.streamerId}`).emit('deposits-updated', payload ?? {});
        return;
      }
      if (!giveawayId) return;

      switch (event) {
        case 'participant-joined':
          this.emitParticipantJoined(giveawayId, payload as ParticipantJoinedPayload);
          break;
        case 'participant-count': {
          const countPayload = payload as
            | { count?: number; eligible?: number; joined?: number; rejected?: number }
            | undefined;
          const eligible =
            typeof countPayload?.eligible === 'number'
              ? countPayload.eligible
              : typeof countPayload?.count === 'number'
                ? countPayload.count
                : 0;
          const joined = typeof countPayload?.joined === 'number' ? countPayload.joined : eligible;
          const rejected =
            typeof countPayload?.rejected === 'number' ? countPayload.rejected : undefined;
          this.emitParticipantCount(giveawayId, { eligible, joined, rejected }, data.streamerId);
          break;
        }
        case 'chat-message-update': {
          // Финальный статус участника после async-валидации правил.
          // Фронт мёрджит по ключу (userId, message, секунда timestamp) и заменяет
          // «Проверяем правила участия...» на eligible/rejectionReason.
          this.emitChatMessage(giveawayId, payload as StreamerChatMessagePayload, data.streamerId);
          break;
        }
        case 'giveaway-started':
          this.emitGiveawayStarted(
            giveawayId,
            (payload ?? {}) as Giveaway | Record<string, unknown>,
          );
          if (data.streamerId) {
            this.server.to(`streamer:${data.streamerId}`).emit('giveaway-started', payload ?? {});
          }
          break;
        case 'giveaway-ended':
          this.flushParticipantJoinedBufferForGiveaway(giveawayId);
          this.emitGiveawayEnded(
            giveawayId,
            (payload ?? { giveawayId }) as Giveaway | Record<string, unknown>,
            data.streamerId,
          );
          break;
        case 'winner-selected':
          this.emitWinnerSelected(giveawayId, payload as Winner | Record<string, unknown>);
          break;
        case 'winner-responded':
          this.emitWinnerResponded(giveawayId, payload as { winnerId: string }, data.streamerId);
          break;
      }
    } catch (error) {
      this.logger.error('Error parsing Redis message:', error);
    }
  }

  async setupRedisSubscriptions() {
    this.giveawayWildcardCallback = (message: string) => this.handleRedisMessage(message);
    this.giveawayEventsCallback = (message: string) => this.handleRedisMessage(message);
    await this.redisService.subscribe(
      GIVEAWAY_REDIS_CHANNELS.wildcard,
      this.giveawayWildcardCallback,
    );
    await this.redisService.subscribe(GIVEAWAY_REDIS_CHANNELS.events, this.giveawayEventsCallback);
  }

  async onModuleInit() {
    await this.setupRedisSubscriptions();
  }
}
