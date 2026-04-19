import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Streamer } from '@prisma/client';
import { StreamersService } from '../streamers/streamers.service';
import { TwitchService } from '../twitch/twitch.service';
import { CryptoService } from '../common/crypto/crypto.service';
import { StreamerInvitesService } from '../streamer-invites/streamer-invites.service';
import { PrismaService } from '../prisma/prisma.service';
import type { StreamerAccessJwtPayload } from './types/streamer-access-jwt.types';

export interface TwitchProfile {
  id: string;
  login: string;
  display_name: string;
  email?: string;
  profile_image_url?: string;
}

export interface TwitchOAuthTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

@Injectable()
export class AuthService {
  constructor(
    private jwtService: JwtService,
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
    return ids.split(',').map((s) => s.trim()).includes(twitchChannelId);
  }

  async validateTwitchStreamer(
    profile: TwitchProfile,
    tokens: TwitchOAuthTokens,
    opts: { inviteToken?: string } = {},
  ) {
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

    // Инвайт обязателен для всех, кроме Twitch-id из ADMIN_TWITCH_IDS (в т.ч. повторный вход и промоут роли).
    if (!isAdminByConfig) {
      if (!opts.inviteToken) {
        throw new UnauthorizedException('Streamer invite required');
      }
      await this.streamerInvitesService.assertInviteValidForOAuth(
        opts.inviteToken,
        streamer?.id ?? null,
      );
    }

    if (!streamer) {
      // Новый стример — расходуем invite (админ из env invite не расходует).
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

  /** Расшифровывает accessToken стримера из БД; null/пустой возвращает как null. */
  decryptAccessToken(encrypted: string | null | undefined): string | null {
    if (!encrypted) return null;
    return this.cryptoService.decrypt(encrypted);
  }

  /** Расшифровывает refreshToken стримера из БД; null/пустой возвращает как null. */
  decryptRefreshToken(encrypted: string | null | undefined): string | null {
    if (!encrypted) return null;
    return this.cryptoService.decrypt(encrypted);
  }

  async login(streamer: Streamer, sessionId?: string) {
    const payload = {
      sub: streamer.id,
      twitchChannelId: streamer.twitchChannelId,
      username: streamer.twitchUsername,
      role: streamer.role ?? 'STREAMER',
      jti: sessionId || this.generateSessionId(), // Session ID
    };

    return {
      access_token: this.jwtService.sign(payload),
      streamer: {
        id: streamer.id,
        twitchChannelId: streamer.twitchChannelId,
        twitchChannelName: streamer.twitchChannelName,
        twitchUsername: streamer.twitchUsername,
        twitchAvatar: streamer.twitchAvatar,
        profileImageUrl: streamer.twitchAvatar ?? undefined,
        displayName: streamer.twitchChannelName ?? undefined,
        role: streamer.role ?? 'STREAMER',
      },
    };
  }

  private generateSessionId(): string {
    return randomUUID();
  }

  async validateJwtPayload(payload: { sub: string }) {
    const streamer = await this.streamersService.findById(payload.sub);
    if (!streamer) {
      throw new UnauthorizedException();
    }
    return streamer;
  }

  /** Без проверки подписи: только извлечь `sub` + `jti` из cookie JWT (logout / terminate sessions). */
  decodeSessionClaims(token: string | undefined): Pick<StreamerAccessJwtPayload, 'sub' | 'jti'> | null {
    if (!token) return null;
    const decoded = this.jwtService.decode(token);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    const o = decoded as Record<string, unknown>;
    const sub = o.sub;
    const jti = o.jti;
    if (typeof sub !== 'string' || typeof jti !== 'string') return null;
    return { sub, jti };
  }

  /**
   * Возвращает профиль стримера для клиента (без токенов).
   * Если аватар в БД пустой — подтягивает из Twitch API и сохраняет.
   */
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
