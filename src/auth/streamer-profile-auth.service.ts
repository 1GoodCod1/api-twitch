import { Injectable } from '@nestjs/common';
import { StreamersService } from '../streamers/streamers.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { StreamerAssistantService } from './streamer-assistant.service.js';
import {
  FULL_ASSISTANT_PERMISSIONS,
  type AccessibleWorkspaceView,
  type AssistantPermissions,
  type SessionAssistantActor,
  type StreamerWithSessionActor,
} from './types/streamer-access-jwt.types.js';

@Injectable()
export class StreamerProfileAuthService {
  constructor(
    private cryptoService: CryptoService,
    private twitchService: TwitchService,
    private streamersService: StreamersService,
    private assistantService: StreamerAssistantService,
  ) {}

  decryptAccessToken(encrypted: string | null | undefined): string | null {
    if (!encrypted) return null;
    return this.cryptoService.decrypt(encrypted);
  }

  decryptRefreshToken(encrypted: string | null | undefined): string | null {
    if (!encrypted) return null;
    return this.cryptoService.decrypt(encrypted);
  }

  async getProfileForClient(streamer: StreamerWithSessionActor): Promise<{
    id: string;
    twitchChannelId: string;
    twitchChannelName: string | null;
    twitchUsername: string | null;
    twitchAvatar: string | null;
    profileImageUrl: string | undefined;
    displayName: string | undefined;
    role: string;
    accessRole: 'OWNER' | 'ASSISTANT';
    actor: SessionAssistantActor | null;
    permissions: AssistantPermissions;
    workspaces: AccessibleWorkspaceView[];
  }> {
    let avatar = streamer.twitchAvatar ?? undefined;
    if (!avatar && streamer.accessToken) {
      try {
        const plainToken = this.cryptoService.decrypt(streamer.accessToken);
        const twitchUser = await this.twitchService.getCurrentUser(plainToken);
        if (twitchUser?.profile_image_url) {
          avatar = twitchUser.profile_image_url;
          await this.streamersService.update(streamer.id, { twitchAvatar: avatar });
        }
      } catch {
        // токен мог протухнуть — не ломаем ответ
      }
    }

    const actor = streamer.__sessionActor;
    const actorTwitchId = actor?.isAssistant ? actor.twitchUserId : streamer.twitchChannelId;
    const workspaces = await this.assistantService.listWorkspacesForTwitchId(actorTwitchId);

    return {
      id: streamer.id,
      twitchChannelId: streamer.twitchChannelId,
      twitchChannelName: streamer.twitchChannelName,
      twitchUsername: streamer.twitchUsername,
      twitchAvatar: avatar ?? streamer.twitchAvatar ?? null,
      profileImageUrl: avatar ?? streamer.twitchAvatar ?? undefined,
      displayName: streamer.twitchChannelName ?? undefined,
      role: streamer.role ?? 'STREAMER',
      accessRole: actor?.isAssistant ? 'ASSISTANT' : 'OWNER',
      actor: actor ?? null,
      permissions: actor?.isAssistant
        ? { ...actor.permissions }
        : { ...FULL_ASSISTANT_PERMISSIONS },
      workspaces,
    };
  }
}
