import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StreamerRole, type Streamer } from '@prisma/client';
import { StreamersService } from '../streamers/streamers.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import type { TwitchOAuthTokens, TwitchProfile } from './types/twitch-oauth.types.js';
import { isStreamerAffiliateBypassLogin } from './utils/streamer-affiliate-bypass.util.js';

@Injectable()
export class TwitchStreamerAuthService {
  constructor(
    private configService: ConfigService,
    private streamersService: StreamersService,
    private twitchService: TwitchService,
    private cryptoService: CryptoService,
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
    const role = this.isAdminTwitchId(twitchUserId) ? StreamerRole.ADMIN : StreamerRole.STREAMER;

    const encryptedAccessToken = this.cryptoService.encrypt(tokens.access_token);
    const encryptedRefreshToken = this.cryptoService.encrypt(tokens.refresh_token);

    let streamer = await this.streamersService.findByTwitchChannelId(twitchUserId);

    const bypassAffiliate = isStreamerAffiliateBypassLogin(this.configService, profile.login);
    const helixEligible =
      profile.broadcaster_type === 'affiliate' || profile.broadcaster_type === 'partner';
    let activityEligible = false;
    if (
      !this.isAdminTwitchId(twitchUserId) &&
      !helixEligible &&
      !bypassAffiliate
    ) {
      activityEligible =
        await this.twitchService.isNonAffiliateAllowedByBroadcastActivity(twitchUserId);
    }
    const isEligibleBroadcaster = helixEligible || bypassAffiliate || activityEligible;

    /**
     * Проверяем каждый логин, не только первую регистрацию иначе зритель в Streamer-базе сохранит доступ навсегда.
     */
    if (!this.isAdminTwitchId(twitchUserId) && !isEligibleBroadcaster) {
      throw new UnauthorizedException(
        'Вход как стример: Twitch Affiliate/Partner, админ (ADMIN_TWITCH_IDS), исключённые логины, либо эфир/VOD/клип свежие (STREAMER_NON_AFFILIATE_BROADCAST_LOOKBACK_DAYS). Иначе — вход зрителя.',
      );
    }

    if (!streamer) {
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
