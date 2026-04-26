import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Streamer } from '@prisma/client';
import { StreamersService } from '../streamers/streamers.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { StreamerInvitesService } from '../streamer-invites/streamer-invites.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { TwitchOAuthTokens, TwitchProfile } from './types/twitch-oauth.types.js';

@Injectable()
export class TwitchStreamerAuthService {
  constructor(
    private configService: ConfigService,
    private streamersService: StreamersService,
    private twitchService: TwitchService,
    private cryptoService: CryptoService,
    private streamerInvitesService: StreamerInvitesService,
    private prisma: PrismaService,
  ) {}

  private isAdminTwitchId(twitchChannelId: string): boolean {
    const ids = this.configService.get<string>('ADMIN_TWITCH_IDS');
    if (!ids) return false;
    return ids
      .split(',')
      .map((s) => s.trim())
      .includes(twitchChannelId);
  }

  async validateTwitchStreamer(
    profile: TwitchProfile,
    tokens: TwitchOAuthTokens,
    opts: { inviteToken?: string } = {},
  ): Promise<Streamer> {
    const twitchUserId =
      typeof profile.id === 'string'
        ? profile.id.trim()
        : profile.id != null && `${profile.id}`.trim() !== ''
          ? String(profile.id).trim()
          : '';
    if (!twitchUserId) {
      throw new UnauthorizedException(
        'Twitch user id is missing after OAuth — cannot load streamer profile',
      );
    }

    const expiresAt = new Date();
    expiresAt.setSeconds(expiresAt.getSeconds() + tokens.expires_in);
    const role = this.isAdminTwitchId(twitchUserId) ? 'ADMIN' : 'STREAMER';

    const encryptedAccessToken = this.cryptoService.encrypt(tokens.access_token);
    const encryptedRefreshToken = this.cryptoService.encrypt(tokens.refresh_token);

    let streamer = await this.streamersService.findByTwitchChannelId(twitchUserId);
    const isAdminByConfig = role === 'ADMIN';

    // Invite требуется только для НОВЫХ стримеров. Существующие логинятся как обычно.
    if (!isAdminByConfig && !streamer) {
      if (!opts.inviteToken) {
        throw new UnauthorizedException('Streamer invite required');
      }
      await this.streamerInvitesService.assertInviteValidForOAuth(
        opts.inviteToken,
        null,
      );
    }

    if (!streamer) {
      if (role !== 'ADMIN') {
        const consumed = await this.streamerInvitesService.consumeAtomically(
          this.prisma,
          opts.inviteToken!,
        );
        if (!consumed) {
          throw new UnauthorizedException('Streamer invite is invalid, expired or already used');
        }
      }

      const channelInfo = await this.twitchService.getChannelInfo(twitchUserId, tokens.access_token);

      streamer = await this.streamersService.create({
        twitchChannelId: channelInfo?.id || twitchUserId,
        twitchChannelName: channelInfo?.display_name || profile.display_name,
        twitchUsername: profile.login,
        twitchAvatar: profile.profile_image_url,
        email: profile.email,
        accessToken: encryptedAccessToken,
        refreshToken: encryptedRefreshToken,
        tokenExpiresAt: expiresAt,
        role,
      });

      if (opts.inviteToken && role !== 'ADMIN') {
        await this.streamerInvitesService.linkStreamer(
          this.prisma,
          opts.inviteToken,
          streamer.id,
        );
      }
    } else {
      streamer = await this.streamersService.update(streamer.id, {
        twitchUsername: profile.login,
        twitchAvatar: profile.profile_image_url,
        email: profile.email || streamer.email,
        accessToken: encryptedAccessToken,
        refreshToken: encryptedRefreshToken,
        tokenExpiresAt: expiresAt,
        isActive: true,
        role,
      });
    }

    return streamer;
  }
}
