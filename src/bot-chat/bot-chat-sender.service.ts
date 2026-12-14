import { Injectable, Logger } from '@nestjs/common';
import { ApiClient } from '@twurple/api';
import { BotAuthService } from './bot-auth.service.js';

/** Twitch: 20 сообщений за 30 с на канал, если бот не модератор (100 — если модератор). Держим запас. */
const WINDOW_MS = 30_000;
const MAX_PER_WINDOW = 18;
/** Лимит Twitch на длину сообщения */
export const CHAT_MESSAGE_MAX = 500;

/**
 * Отправка сообщений в чат от имени бота сайта (Helix Send Chat Message, токен бота).
 * Свой лимит на канал, чтобы Twitch не начал отклонять сообщения.
 */
@Injectable()
export class BotChatSenderService {
  private readonly logger = new Logger(BotChatSenderService.name);
  private client: { api: ApiClient; userId: string } | null = null;
  private building: Promise<{ api: ApiClient; userId: string } | null> | null = null;
  private readonly sent = new Map<string, number[]>();

  constructor(private readonly botAuth: BotAuthService) {}

  /** Сбросить клиент после переавторизации бота. */
  reset(): void {
    this.client = null;
    this.building = null;
  }

  private async getClient(): Promise<{ api: ApiClient; userId: string } | null> {
    if (this.client) return this.client;
    if (!this.building) {
      this.building = (async () => {
        const cred = await this.botAuth.getCredential();
        if (!BotAuthService.canWrite(cred)) return null;
        const built = await this.botAuth.buildAuthProvider();
        if (!built) return null;
        this.client = { api: new ApiClient({ authProvider: built.authProvider }), userId: built.userId };
        return this.client;
      })().finally(() => {
        this.building = null;
      });
    }
    return this.building;
  }

  /** Свободно ли место в окне лимита канала (и сразу занять его). */
  private takeSlot(channelId: string): boolean {
    const now = Date.now();
    const list = (this.sent.get(channelId) ?? []).filter((t) => now - t < WINDOW_MS);
    if (list.length >= MAX_PER_WINDOW) {
      this.sent.set(channelId, list);
      return false;
    }
    list.push(now);
    this.sent.set(channelId, list);
    return true;
  }

  /** Бот сайта — сам этот пользователь (свои сообщения не обрабатываем). */
  async botUserId(): Promise<string | null> {
    return (await this.getClient())?.userId ?? null;
  }

  /**
   * Отправить сообщение в чат канала. replyTo — id сообщения зрителя (ответ ветки).
   * false — бот не может писать, упёрлись в лимит или Twitch отказал.
   */
  async send(channelId: string, text: string, replyTo?: string): Promise<boolean> {
    const message = text.replace(/\s+/g, ' ').trim().slice(0, CHAT_MESSAGE_MAX);
    if (!message) return false;
    const client = await this.getClient();
    if (!client) return false;
    if (!this.takeSlot(channelId)) {
      this.logger.debug(`chat send skipped (rate limit) channel ${channelId}`);
      return false;
    }
    try {
      const res = await client.api.asUser(client.userId, (ctx) =>
        ctx.chat.sendChatMessage(channelId, message, replyTo ? { replyParentMessageId: replyTo } : undefined),
      );
      if (!res.isSent) {
        this.logger.warn(`chat send dropped by Twitch: ${res.dropReasonMessage ?? res.dropReasonCode ?? '?'}`);
        return false;
      }
      return true;
    } catch (err) {
      this.logger.warn(`chat send failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
}
