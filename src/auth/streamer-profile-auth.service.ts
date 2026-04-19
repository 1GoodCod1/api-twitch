import { Injectable } from '@nestjs/common';
import type { Streamer } from '@prisma/client';
import { StreamersService } from '../streamers/streamers.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';

@Injectable()
export class StreamerProfileAuthService {
  constructor(
    private cryptoService: CryptoService,
    private twitchService: TwitchService,
    private streamersService: StreamersService,
  ) {}

  decryptAccessToken(encrypted: string | null | undefined): string | null {
    if (!encrypted) return null;
    return this.cryptoService.decrypt(encrypted);
  }

  decryptRefreshToken(encrypted: string | null | undefined): string | null {
    if (!encrypted) return null;
    return this.cryptoService.decrypt(encrypted);
  }

  async getProfileForClient(streamer: Streamer): Promise<{
    id: string;
    twitchChannelId: string;
    twitchChannelName: string | null;
    twitchUsername: string | null;
    twitchAvatar: string | null;
    profileImageUrl: string | undefined;
    displayName: string | undefined;
    role: string;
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
    return {
      id: streamer.id,
      twitchChannelId: streamer.twitchChannelId,
      twitchChannelName: streamer.twitchChannelName,
      twitchUsername: streamer.twitchUsername,
      twitchAvatar: avatar ?? streamer.twitchAvatar ?? null,
      profileImageUrl: avatar ?? streamer.twitchAvatar ?? undefined,
      displayName: streamer.twitchChannelName ?? undefined,
      role: streamer.role ?? 'STREAMER',
    };
  }
}
