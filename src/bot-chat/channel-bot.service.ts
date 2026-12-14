import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Streamer } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { BotAuthService } from './bot-auth.service.js';
import { BotChatEventSubService } from './bot-chat-eventsub.service.js';

export interface ChannelBotStatus {
  ready: boolean;
  botLogin: string | null;
  enabled: boolean;
  moderator: boolean | null;
  checkError: 'scope' | 'twitch' | null;
  watchtime: boolean;
  streak: boolean;
  commands: boolean;
  /** Бот авторизован с правом писать в чат (иначе команды молчат — нужна переавторизация бота) */
  canSend: boolean;
}

type BotPatch = {
  enabled?: boolean;
  watchtime?: boolean;
  streak?: boolean;
  commands?: boolean;
};

@Injectable()
export class ChannelBotService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly botAuth: BotAuthService,
    private readonly config: ConfigService,
    private readonly crypto: CryptoService,
    private readonly botChat: BotChatEventSubService,
  ) {}

  async status(
    streamer: Pick<Streamer, 'id' | 'twitchChannelId' | 'accessToken'>,
    check: boolean,
  ): Promise<ChannelBotStatus> {
    const row = await this.prisma.streamer.findUniqueOrThrow({
      where: { id: streamer.id },
      select: {
        botEnabled: true,
        botWatchtime: true,
        botStreak: true,
        botCommands: true,
        twitchChannelId: true,
        accessToken: true,
      },
    });
    const cred = await this.botAuth.getCredential();
    const base: ChannelBotStatus = {
      ready: !!cred,
      botLogin: cred?.twitchUsername ?? null,
      enabled: row.botEnabled,
      moderator: null,
      checkError: null,
      watchtime: row.botWatchtime,
      streak: row.botStreak,
      commands: row.botCommands,
      canSend: BotAuthService.canWrite(cred),
    };
    if (!check || !cred) return base;
    if (cred.twitchUserId === row.twitchChannelId) {
      return { ...base, moderator: true, checkError: null };
    }
    const rawAccessToken = this.crypto.isEncrypted(row.accessToken)
      ? this.crypto.decrypt(row.accessToken)
      : row.accessToken;
    const mod = await this.looksLikeModerator(
      row.twitchChannelId,
      rawAccessToken,
      cred.twitchUserId,
    );
    return { ...base, moderator: mod.moderator, checkError: mod.checkError };
  }

  async viewerFacts(streamerId: string, channelId: string, twitchUserId: string) {
    const [row, messagesCount] = await Promise.all([
      this.prisma.channelViewer.findUnique({
        where: { streamerId_twitchUserId: { streamerId, twitchUserId } },
      }),
      this.prisma.chatMessage.count({
        where: { channelId, twitchUserId },
      }),
    ]);
    return {
      watchtimeMinutes: row?.watchtimeMinutes ?? 0,
      currentStreak: row?.currentStreak ?? 0,
      bestStreak: row?.bestStreak ?? 0,
      messagesCount,
      // Telegram, привязанный зрителем командой «!тг» в чате этого канала
      telegram: row?.telegram ?? null,
      telegramAt: row?.telegramAt ? row.telegramAt.toISOString() : null,
    };
  }

  async update(streamerId: string, patch: BotPatch): Promise<void> {
    const row = await this.prisma.streamer.update({
      where: { id: streamerId },
      data: {
        ...(patch.enabled !== undefined ? { botEnabled: patch.enabled } : {}),
        ...(patch.watchtime !== undefined ? { botWatchtime: patch.watchtime } : {}),
        ...(patch.streak !== undefined ? { botStreak: patch.streak } : {}),
        ...(patch.commands !== undefined ? { botCommands: patch.commands } : {}),
      },
      select: { twitchChannelId: true, botEnabled: true, botCommands: true },
    });
    // Бот сразу заходит в чат канала ради команд или выходит из него
    this.botChat.setCommandChannel(row.twitchChannelId, row.botEnabled && row.botCommands);
  }

  private async looksLikeModerator(
    channelId: string,
    accessToken: string,
    botUserId: string,
  ): Promise<{ moderator: boolean | null; checkError: 'scope' | 'twitch' | null }> {
    const clientId = this.config.get<string>('TWITCH_CLIENT_ID') ?? '';
    let cursor: string | undefined;
    try {
      do {
        const url = new URL('https://api.twitch.tv/helix/moderation/moderators');
        url.searchParams.set('broadcaster_id', channelId);
        url.searchParams.set('user_id', botUserId);
        url.searchParams.set('first', '100');
        if (cursor) url.searchParams.set('after', cursor);
        const res = await fetch(url, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Client-Id': clientId,
          },
        });
        if (res.status === 401 || res.status === 403)
          return { moderator: null, checkError: 'scope' };
        if (!res.ok) return { moderator: null, checkError: 'twitch' };
        const body = (await res.json()) as {
          data?: { user_id: string }[];
          pagination?: { cursor?: string };
        };
        if (body.data?.some((mod) => mod.user_id === botUserId)) {
          return { moderator: true, checkError: null };
        }
        cursor = body.pagination?.cursor;
      } while (cursor);
      return { moderator: false, checkError: null };
    } catch {
      return { moderator: null, checkError: 'twitch' };
    }
  }
}
