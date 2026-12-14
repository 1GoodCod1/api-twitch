import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { StreamerAssistant } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { RedisService } from '../redis/redis.service.js';
import { SessionService } from './services/session.service.js';
import { GIVEAWAY_REDIS_CHANNELS } from '../twitch-chat/giveaway-redis.constants.js';
import {
  FULL_ASSISTANT_PERMISSIONS,
  type AccessibleWorkspaceView,
  type AssistantPermissions,
  type SessionAssistantActor,
  type StreamerAssistantView,
  type StreamerWithSessionActor,
} from './types/streamer-access-jwt.types.js';

@Injectable()
export class StreamerAssistantService {
  private readonly logger = new Logger(StreamerAssistantService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly twitchService: TwitchService,
    private readonly redisService: RedisService,
    private readonly sessionService: SessionService,
  ) {}

  toView(row: StreamerAssistant): StreamerAssistantView {
    return {
      id: row.id,
      streamerId: row.streamerId,
      twitchUserId: row.twitchUserId,
      twitchUsername: row.twitchUsername,
      displayName: row.displayName,
      twitchAvatar: row.twitchAvatar ?? null,
      permissions: {
        manageGiveaways: row.manageGiveaways,
        manageDeposits: row.manageDeposits,
        manageBot: row.manageBot,
        manageBlocklist: row.manageBlocklist,
      },
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  toSessionActor(row: StreamerAssistant): SessionAssistantActor {
    return {
      isAssistant: true,
      twitchUserId: row.twitchUserId,
      twitchUsername: row.twitchUsername,
      displayName: row.displayName,
      twitchAvatar: row.twitchAvatar ?? null,
      permissions: {
        manageGiveaways: row.manageGiveaways,
        manageDeposits: row.manageDeposits,
        manageBot: row.manageBot,
        manageBlocklist: row.manageBlocklist,
      },
    };
  }

  assistantSessionOwnerKey(streamerId: string, twitchUserId: string): string {
    return `assistant:${streamerId}:${twitchUserId}`;
  }

  private async publishAssistantChanged(
    streamerId: string,
    assistant: StreamerAssistantView | null,
  ): Promise<void> {
    try {
      await this.redisService.publish(
        GIVEAWAY_REDIS_CHANNELS.events,
        JSON.stringify({
          event: 'assistant-updated',
          streamerId,
          payload: { assistant },
        }),
      );
    } catch {
      /* ignore redis pub error */
    }
  }

  async getForStreamer(streamerId: string): Promise<StreamerAssistantView | null> {
    const row = await this.prisma.streamerAssistant.findUnique({
      where: { streamerId },
    });
    return row ? this.toView(row) : null;
  }

  async getRawForStreamer(streamerId: string): Promise<StreamerAssistant | null> {
    return this.prisma.streamerAssistant.findUnique({
      where: { streamerId },
    });
  }

  /** Поиск и проверка кандидата по нику Twitch с возвратом его неизменяемого Twitch User ID */
  async lookupTwitchCandidate(owner: StreamerWithSessionActor, rawNick: string) {
    if (owner.__sessionActor?.isAssistant) {
      throw new ForbiddenException('Только владелец канала может искать и назначать ассистента');
    }

    const cleanNick = (rawNick || '').replace(/^@/, '').trim().toLowerCase();
    if (!cleanNick) {
      throw new BadRequestException('Введите никнейм Twitch ассистента');
    }

    const found = await this.twitchService.getUserByUsername(cleanNick);
    if (!found || !found.id) {
      throw new NotFoundException(`Пользователь Twitch @${cleanNick} не найден`);
    }

    const twitchUserId = String(found.id).trim();
    if (
      twitchUserId === owner.twitchChannelId ||
      found.login.toLowerCase() === owner.twitchUsername.toLowerCase()
    ) {
      throw new BadRequestException('Нельзя добавить самого себя ассистентом своего канала');
    }

    return {
      twitchUserId,
      twitchUsername: found.login.toLowerCase(),
      displayName: found.display_name || found.login,
      twitchAvatar: found.profile_image_url ?? null,
    };
  }

  /**
   * Находит пользователя Twitch по нику, берёт его постоянный Twitch User ID
   * и намертво закрепляет за каналом стримера (строго максимум 1 ассистент!).
   */
  async bindAssistant(
    owner: StreamerWithSessionActor,
    input: {
      twitchUsername: string;
      permissions?: Partial<AssistantPermissions>;
    },
  ): Promise<StreamerAssistantView> {
    if (owner.__sessionActor?.isAssistant) {
      throw new ForbiddenException('Только владелец канала может назначать ассистента');
    }

    const existing = await this.prisma.streamerAssistant.findUnique({
      where: { streamerId: owner.id },
    });
    if (existing) {
      throw new BadRequestException(
        `За каналом уже закреплён 1 ассистент: @${existing.displayName} (Twitch ID: ${existing.twitchUserId}). Доступен только 1 ассистент — сначала отвяжите текущего.`,
      );
    }

    const candidate = await this.lookupTwitchCandidate(owner, input.twitchUsername);
    const perms: AssistantPermissions = {
      manageGiveaways: input.permissions?.manageGiveaways ?? true,
      manageDeposits: input.permissions?.manageDeposits ?? true,
      manageBot: input.permissions?.manageBot ?? true,
      manageBlocklist: input.permissions?.manageBlocklist ?? true,
    };

    const created = await this.prisma.streamerAssistant.create({
      data: {
        streamerId: owner.id,
        twitchUserId: candidate.twitchUserId,
        twitchUsername: candidate.twitchUsername,
        displayName: candidate.displayName,
        twitchAvatar: candidate.twitchAvatar,
        manageGiveaways: perms.manageGiveaways,
        manageDeposits: perms.manageDeposits,
        manageBot: perms.manageBot,
        manageBlocklist: perms.manageBlocklist,
      },
    });

    const view = this.toView(created);
    await this.publishAssistantChanged(owner.id, view);
    this.logger.log(
      `Streamer ${owner.twitchUsername} (${owner.id}) pinned sole assistant @${created.twitchUsername} (Twitch ID: ${created.twitchUserId})`,
    );
    return view;
  }

  /** Обновление прав единственного закреплённого ассистента (мгновенно применяется ко всем запросам) */
  async updatePermissions(
    owner: StreamerWithSessionActor,
    patch: Partial<AssistantPermissions>,
  ): Promise<StreamerAssistantView> {
    if (owner.__sessionActor?.isAssistant) {
      throw new ForbiddenException('Ассистент не может изменять собственные права');
    }

    const existing = await this.prisma.streamerAssistant.findUnique({
      where: { streamerId: owner.id },
    });
    if (!existing) {
      throw new NotFoundException('На канале нет закреплённого ассистента');
    }

    const updated = await this.prisma.streamerAssistant.update({
      where: { streamerId: owner.id },
      data: {
        ...(typeof patch.manageGiveaways === 'boolean'
          ? { manageGiveaways: patch.manageGiveaways }
          : {}),
        ...(typeof patch.manageDeposits === 'boolean'
          ? { manageDeposits: patch.manageDeposits }
          : {}),
        ...(typeof patch.manageBot === 'boolean' ? { manageBot: patch.manageBot } : {}),
        ...(typeof patch.manageBlocklist === 'boolean'
          ? { manageBlocklist: patch.manageBlocklist }
          : {}),
      },
    });

    const view = this.toView(updated);
    await this.publishAssistantChanged(owner.id, view);
    return view;
  }

  /** Отвязка ассистента с мгновенным завершением его активных сессий в Redis */
  async unbindAssistant(owner: StreamerWithSessionActor): Promise<void> {
    if (owner.__sessionActor?.isAssistant) {
      throw new ForbiddenException('Только владелец канала может отвязать ассистента');
    }

    const existing = await this.prisma.streamerAssistant.findUnique({
      where: { streamerId: owner.id },
    });
    if (!existing) {
      return;
    }

    await this.prisma.streamerAssistant.delete({
      where: { streamerId: owner.id },
    });

    const ownerKey = this.assistantSessionOwnerKey(owner.id, existing.twitchUserId);
    await this.sessionService.terminateAllUserSessions(ownerKey).catch(() => undefined);
    await this.publishAssistantChanged(owner.id, null);

    this.logger.log(
      `Streamer ${owner.twitchUsername} (${owner.id}) unbound assistant @${existing.twitchUsername} (Twitch ID: ${existing.twitchUserId})`,
    );
  }

  /** Синхронизирует отображаемый ник и аватарку при входе, сохраняя неизменный twitchUserId */
  async syncProfileByTwitchId(
    twitchUserId: string,
    twitchUsername: string,
    displayName?: string,
    twitchAvatar?: string | null,
  ): Promise<void> {
    const cleanId = twitchUserId.trim();
    if (!cleanId) return;
    await this.prisma.streamerAssistant
      .updateMany({
        where: { twitchUserId: cleanId },
        data: {
          twitchUsername: twitchUsername.toLowerCase(),
          ...(displayName ? { displayName } : {}),
          ...(twitchAvatar ? { twitchAvatar } : {}),
        },
      })
      .catch(() => undefined);
  }

  /** Находит канал стримера, где данный Twitch User ID закреплён как ассистент */
  async findAssistedStreamerForTwitchId(
    twitchUserId: string,
  ): Promise<StreamerWithSessionActor | null> {
    const cleanId = twitchUserId.trim();
    if (!cleanId) return null;

    const row = await this.prisma.streamerAssistant.findFirst({
      where: { twitchUserId: cleanId },
      include: { streamer: true },
      orderBy: { createdAt: 'desc' },
    });

    if (!row || !row.streamer || !row.streamer.isActive) {
      return null;
    }

    return {
      ...row.streamer,
      __sessionActor: this.toSessionActor(row),
    };
  }

  /** Все доступные кабинеты для данного Twitch User ID (свой канал + каналы, где он закреплён ассистентом) */
  async listWorkspacesForTwitchId(twitchUserId: string): Promise<AccessibleWorkspaceView[]> {
    const cleanId = twitchUserId.trim();
    if (!cleanId) return [];

    const out: AccessibleWorkspaceView[] = [];
    const own = await this.prisma.streamer.findUnique({
      where: { twitchChannelId: cleanId },
    });
    if (own && own.isActive) {
      out.push({
        streamerId: own.id,
        twitchChannelId: own.twitchChannelId,
        twitchChannelName: own.twitchChannelName,
        twitchUsername: own.twitchUsername,
        twitchAvatar: own.twitchAvatar ?? null,
        accessRole: 'OWNER',
        permissions: { ...FULL_ASSISTANT_PERMISSIONS },
      });
    }

    const assisted = await this.prisma.streamerAssistant.findMany({
      where: { twitchUserId: cleanId },
      include: { streamer: true },
      orderBy: { createdAt: 'desc' },
    });
    for (const row of assisted) {
      if (row.streamer?.isActive && row.streamer.id !== own?.id) {
        out.push({
          streamerId: row.streamer.id,
          twitchChannelId: row.streamer.twitchChannelId,
          twitchChannelName: row.streamer.twitchChannelName,
          twitchUsername: row.streamer.twitchUsername,
          twitchAvatar: row.streamer.twitchAvatar ?? null,
          accessRole: 'ASSISTANT',
          permissions: {
            manageGiveaways: row.manageGiveaways,
            manageDeposits: row.manageDeposits,
            manageBot: row.manageBot,
            manageBlocklist: row.manageBlocklist,
          },
        });
      }
    }

    return out;
  }

  /** Подготавливает целевой объект StreamerWithSessionActor для переключения кабинета по Twitch User ID */
  async resolveWorkspaceTarget(
    actorTwitchId: string,
    targetStreamerId: string,
  ): Promise<StreamerWithSessionActor> {
    const cleanActor = actorTwitchId.trim();
    const streamer = await this.prisma.streamer.findUnique({
      where: { id: targetStreamerId },
    });
    if (!streamer || !streamer.isActive) {
      throw new NotFoundException('Канал не найден');
    }

    if (streamer.twitchChannelId === cleanActor) {
      return streamer;
    }

    const assistant = await this.prisma.streamerAssistant.findUnique({
      where: { streamerId: streamer.id },
    });
    if (!assistant || assistant.twitchUserId !== cleanActor) {
      throw new ForbiddenException('Ваш Twitch ID не закреплён как ассистент этого канала');
    }

    return {
      ...streamer,
      __sessionActor: this.toSessionActor(assistant),
    };
  }
}
