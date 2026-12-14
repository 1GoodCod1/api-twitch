import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import jwt from 'jsonwebtoken';
import type { ExtensionJwtPayload } from './dto/extension-payload.dto.js';
import { StreamersService } from '../streamers/streamers.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { ExtensionService } from './extension.service.js';
import { StreamerRole } from '@prisma/client';

@Injectable()
export class ExtensionOAuthService {
  private readonly logger = new Logger(ExtensionOAuthService.name);
  private readonly secret: Buffer;

  constructor(
    private readonly config: ConfigService,
    private readonly streamers: StreamersService,
    private readonly twitch: TwitchService,
    private readonly crypto: CryptoService,
    private readonly extensionService: ExtensionService,
  ) {
    const raw = this.config.getOrThrow<string>('TWITCH_EXT_SECRET');
    this.secret = Buffer.from(raw, 'base64');
  }

  verifyExtToken(token: string): ExtensionJwtPayload {
    try {
      return jwt.verify(token, this.secret, { algorithms: ['HS256'] }) as ExtensionJwtPayload;
    } catch {
      throw new UnauthorizedException('Invalid extension token');
    }
  }

  /**
   * Called after OAuth callback — upserts streamer without invite/affiliate restrictions.
   * Extension flow: the broadcaster is already authenticated by Twitch in the extension,
   * so we trust the channel_id from their ext JWT. We just store their OAuth tokens.
   */
  async upsertStreamerFromOAuth(opts: {
    channelId: string;
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    profile: {
      login: string;
      displayName: string;
      email?: string;
      profileImageUrl?: string;
    };
  }) {
    const expiresAt = new Date();
    expiresAt.setSeconds(expiresAt.getSeconds() + opts.expiresIn);

    const encAccess = this.crypto.encrypt(opts.accessToken);
    const encRefresh = this.crypto.encrypt(opts.refreshToken);

    const adminIds = this.config.get<string>('ADMIN_TWITCH_IDS') ?? '';
    const isAdmin = adminIds
      .split(',')
      .map((s) => s.trim())
      .includes(opts.channelId);
    const role = isAdmin ? StreamerRole.ADMIN : StreamerRole.STREAMER;

    const existing = await this.streamers.findByTwitchChannelId(opts.channelId);

    if (existing) {
      const updated = await this.streamers.update(existing.id, {
        twitchUsername: opts.profile.login,
        twitchAvatar: opts.profile.profileImageUrl,
        email: opts.profile.email ?? existing.email,
        accessToken: encAccess,
        refreshToken: encRefresh,
        tokenExpiresAt: expiresAt,
        isActive: true,
        role,
      });
      this.extensionService.invalidateStreamerCache(opts.channelId);
      return updated;
    }

    const channelInfo = await this.twitch
      .getChannelInfo(opts.channelId, opts.accessToken)
      .catch(() => null);

    const created = await this.streamers.create({
      twitchChannelId: opts.channelId,
      twitchChannelName: channelInfo?.display_name ?? opts.profile.displayName,
      twitchUsername: opts.profile.login,
      twitchAvatar: opts.profile.profileImageUrl,
      email: opts.profile.email,
      accessToken: encAccess,
      refreshToken: encRefresh,
      tokenExpiresAt: expiresAt,
      role,
    });
    this.extensionService.invalidateStreamerCache(opts.channelId);
    return created;
  }
}
