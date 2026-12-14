import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { PromService } from '../metrics/prom.service.js';
import {
  PUBG_KEYS,
  PUBG_MEMBER_SEP,
  PUBG_NAMES_SNAPSHOT_CAP,
  PUBG_REDIS_CHANNELS,
  type PublicGiveawayWinner,
  type PublicGiveawayStatus,
} from './public-giveaway.constants.js';

const BATCH_INTERVAL_MS = 80;
const BATCH_MAX = 50;

function resolveWsCorsOrigin(): string | string[] | boolean {
  const raw = (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || '').trim();
  const origins = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (origins.length > 0) return origins.length === 1 ? origins[0] : origins;
  return process.env.NODE_ENV === 'production' ? false : 'http://localhost:3001';
}

@WebSocketGateway({
  cors: { origin: resolveWsCorsOrigin(), credentials: true },
  namespace: '/public-giveaways',
})
export class PublicGiveawayGateway
  implements OnModuleInit, OnModuleDestroy, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer() server!: Server;
  private readonly logger = new Logger(PublicGiveawayGateway.name);

  private readonly joinBuffer = new Map<string, PublicGiveawayWinner[]>();
  private readonly latestCount = new Map<string, number>();
  private batchTimer: ReturnType<typeof setInterval> | null = null;
  private wsCallback?: (message: string) => void;

  constructor(
    private readonly redis: RedisService,
    private readonly prom: PromService,
  ) {}

  handleConnection(): void {
    this.prom.wsConnect();
  }

  handleDisconnect(): void {
    this.prom.wsDisconnect();
  }

  async onModuleInit(): Promise<void> {
    this.batchTimer = setInterval(() => this.flushAll(), BATCH_INTERVAL_MS);
    this.wsCallback = (message: string) => this.handleRedisMessage(message);
    await this.redis.subscribe(PUBG_REDIS_CHANNELS.ws, this.wsCallback);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.batchTimer) {
      clearInterval(this.batchTimer);
      this.batchTimer = null;
    }
    this.flushAll();
    if (this.wsCallback) {
      await this.redis.unsubscribe(PUBG_REDIS_CHANNELS.ws, this.wsCallback);
      this.wsCallback = undefined;
    }
    this.joinBuffer.clear();
    this.latestCount.clear();
  }

  @SubscribeMessage('join')
  async handleJoin(@ConnectedSocket() client: Socket, @MessageBody() data: { id?: string }) {
    const id = data?.id;
    if (!id || typeof id !== 'string' || id.length > 64) {
      client.emit('error', { message: 'Invalid id' });
      return;
    }
    const room = `pubg:${id}`;
    client.join(room);
    const [members, count, metaRaw] = await Promise.all([
      this.redis.srandmemberCount(PUBG_KEYS.names(id), PUBG_NAMES_SNAPSHOT_CAP),
      this.redis.scard(PUBG_KEYS.names(id)),
      this.redis.get(PUBG_KEYS.meta(id)),
    ]);
    const participants = members.map((m) => this.parseMember(m));
    const drawRaw = await this.redis.get(PUBG_KEYS.draw(id));
    const drawState = drawRaw ? (JSON.parse(drawRaw) as unknown) : null;
    let status: PublicGiveawayStatus = 'ended';
    if (metaRaw) {
      try {
        status = (JSON.parse(metaRaw) as { status?: PublicGiveawayStatus }).status ?? 'ended';
      } catch {
        /* ignore */
      }
    }
    client.emit('snapshot', { id, participants, count, drawState, status });
  }

  @SubscribeMessage('leave')
  handleLeave(@ConnectedSocket() client: Socket, @MessageBody() data: { id?: string }) {
    if (data?.id) client.leave(`pubg:${data.id}`);
  }

  private handleRedisMessage(message: string): void {
    if (!this.server) return;
    try {
      const data = JSON.parse(message) as {
        event?: string;
        id?: string;
        payload?: unknown;
        count?: number;
      };
      const { event, id } = data;
      if (!id) return;

      switch (event) {
        case 'participant-joined': {
          const p = data.payload as PublicGiveawayWinner | undefined;
          if (p) {
            const buf = this.joinBuffer.get(id) ?? [];
            buf.push(p);
            this.joinBuffer.set(id, buf);
          }
          if (typeof data.count === 'number') this.latestCount.set(id, data.count);
          if ((this.joinBuffer.get(id)?.length ?? 0) >= BATCH_MAX) this.flush(id);
          break;
        }
        case 'participants-joined': {
          const rawPayload = data.payload as
            | PublicGiveawayWinner[]
            | { participants?: PublicGiveawayWinner[] }
            | undefined;
          const arr = Array.isArray(rawPayload)
            ? rawPayload
            : Array.isArray(rawPayload?.participants)
              ? rawPayload.participants
              : undefined;
          if (arr && arr.length > 0) {
            const buf = this.joinBuffer.get(id) ?? [];
            for (const p of arr) buf.push(p);
            this.joinBuffer.set(id, buf);
          }
          if (typeof data.count === 'number') this.latestCount.set(id, data.count);
          this.flush(id);
          break;
        }
        case 'pubg-winner':
          this.server.to(`pubg:${id}`).emit('winner', data.payload);
          break;
        case 'pubg-draw-state':
          this.server.to(`pubg:${id}`).emit('draw-state', data.payload);
          break;
        case 'pubg-ended':
          this.flush(id);
          this.server.to(`pubg:${id}`).emit('ended', { id });
          break;
      }
    } catch (err) {
      this.logger.error(`pubg:ws parse error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private flushAll(): void {
    for (const id of [...this.joinBuffer.keys()]) this.flush(id);
  }

  private flush(id: string): void {
    if (!this.server) return;
    const participants = this.joinBuffer.get(id);
    if (!participants || participants.length === 0) return;
    this.joinBuffer.set(id, []);

    const room = `pubg:${id}`;
    if (participants.length === 1) {
      this.server.to(room).emit('participant-joined', participants[0]);
    } else {
      this.server
        .to(room)
        .emit('participants-joined-batch', { participants, count: participants.length });
    }
    this.prom.incWsEmitted();
    const count = this.latestCount.get(id);
    if (typeof count === 'number') {
      this.server.to(room).emit('participant-count', { id, count });
    }
  }

  private parseMember(member: string): PublicGiveawayWinner {
    const sep = member.indexOf(PUBG_MEMBER_SEP);
    if (sep === -1) return { twitchUserId: '', username: member };
    return { twitchUserId: member.slice(0, sep), username: member.slice(sep + 1) };
  }
}
