import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type Bull from 'bull';
import { ChatMessageArchiveService } from './chat-message-archive.service.js';
import { GiveawayChatRuntimeService } from './giveaway-chat-runtime.service.js';
import { TwitchChatGiveawayRedisListenerService } from './twitch-chat-giveaway-redis-listener.service.js';
import { TwitchChatMessageProcessorService } from './twitch-chat-message-processor.service.js';
import type { ChatMessageEvent } from './chat-message-event.types.js';

export type { ChatMessageEvent } from './chat-message-event.types.js';

// TODO(prod): при офлайне стримера — завершать активные розыгрыши и снимать регистрацию канала (unregisterGiveaway).

/**
 * Оркестратор: жизненный цикл, Bull worker, публичные методы для остального приложения.
 * Логика разнесена по GiveawayChatRuntimeService, ChatMessageArchiveService, Redis listener, Processor.
 */
@Processor('chat-messages')
@Injectable()
export class TwitchChatService implements OnModuleInit, OnModuleDestroy {
  constructor(
    private readonly runtime: GiveawayChatRuntimeService,
    private readonly archive: ChatMessageArchiveService,
    private readonly redisListener: TwitchChatGiveawayRedisListenerService,
    private readonly processor: TwitchChatMessageProcessorService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.runtime.loadActiveGiveaways();
    await this.redisListener.subscribeAll();
    this.archive.startPeriodicFlush();
  }

  async onModuleDestroy(): Promise<void> {
    await this.redisListener.unsubscribeAll();
    await this.archive.shutdown();
    this.runtime.clearAll();
  }

  /** Метрики архивного буфера для monitoring эндпоинта. */
  getChatBufferStats(): { size: number; dropped: number } {
    return this.archive.getChatBufferStats();
  }

  @Process({ concurrency: 20 })
  async processChatMessage(job: Bull.Job<ChatMessageEvent>): Promise<void> {
    await this.processor.handleChatMessage(job.data);
  }

  async handleChatMessage(event: ChatMessageEvent): Promise<void> {
    await this.processor.handleChatMessage(event);
  }

  async registerGiveaway(giveawayId: string, channelId: string): Promise<void> {
    this.runtime.registerGiveaway(giveawayId, channelId);
  }

  async unregisterGiveaway(giveawayId: string): Promise<void> {
    this.runtime.unregisterGiveaway(giveawayId);
  }
}
