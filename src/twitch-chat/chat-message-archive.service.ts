import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  CHAT_MESSAGE_BATCH_INTERVAL_MS,
  CHAT_MESSAGE_BATCH_MAX,
  CHAT_MESSAGE_BUFFER_HIGH_WATERMARK,
} from './twitch-chat.constants.js';

export interface ChatMessageBatchRow {
  userId: string;
  giveawayId: string;
  twitchUserId: string;
  twitchUsername: string;
  message: string;
  channelId: string;
  timestamp: Date;
}

/**
 * Best-effort архив чата в БД: буфер, дроп при перегрузке, периодический flush.
 */
@Injectable()
export class ChatMessageArchiveService {
  private readonly logger = new Logger(ChatMessageArchiveService.name);
  private readonly chatMessageBuffer: ChatMessageBatchRow[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private chatMessagesDroppedCount = 0;
  private lastOverloadLogAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  startPeriodicFlush(): void {
    if (this.flushTimer != null) return;
    this.flushTimer = setInterval(() => {
      void this.flushChatMessageBuffer();
    }, CHAT_MESSAGE_BATCH_INTERVAL_MS);
  }

  async shutdown(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushChatMessageBuffer();
    this.chatMessageBuffer.length = 0;
    this.chatMessagesDroppedCount = 0;
  }

  getChatBufferStats(): { size: number; dropped: number } {
    return {
      size: this.chatMessageBuffer.length,
      dropped: this.chatMessagesDroppedCount,
    };
  }

  pushChatMessageToBuffer(row: ChatMessageBatchRow): void {
    if (this.chatMessageBuffer.length >= CHAT_MESSAGE_BUFFER_HIGH_WATERMARK) {
      const dropCount = Math.floor(CHAT_MESSAGE_BUFFER_HIGH_WATERMARK / 10);
      this.chatMessageBuffer.splice(0, dropCount);
      this.chatMessagesDroppedCount += dropCount;

      const now = Date.now();
      if (now - this.lastOverloadLogAt > 5_000) {
        this.lastOverloadLogAt = now;
        this.logger.warn(
          `[chat-archive] buffer overload: dropped ${dropCount} old messages (total dropped: ${this.chatMessagesDroppedCount})`,
        );
      }
    }

    this.chatMessageBuffer.push(row);
    if (this.chatMessageBuffer.length >= CHAT_MESSAGE_BATCH_MAX) {
      void this.flushChatMessageBuffer().catch((err) =>
        this.logger.error(
          'flushChatMessageBuffer error',
          err instanceof Error ? err.stack : String(err),
        ),
      );
    }
  }

  private async flushChatMessageBuffer(): Promise<void> {
    if (this.chatMessageBuffer.length === 0) return;
    const batch = this.chatMessageBuffer.splice(0, CHAT_MESSAGE_BATCH_MAX);
    try {
      await this.prisma.chatMessage.createMany({
        data: batch.map((r) => ({
          userId: r.userId,
          giveawayId: r.giveawayId,
          twitchUserId: r.twitchUserId,
          twitchUsername: r.twitchUsername,
          message: r.message,
          channelId: r.channelId,
          timestamp: r.timestamp,
        })),
      });
    } catch (err) {
      this.logger.error(
        'flushChatMessageBuffer error',
        err instanceof Error ? err.stack : String(err),
      );
      this.chatMessageBuffer.push(...batch);
    }
  }
}
