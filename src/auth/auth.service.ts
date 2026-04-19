import { Injectable } from '@nestjs/common';
import type { Streamer } from '@prisma/client';
import { TwitchStreamerAuthService } from './twitch-streamer-auth.service.js';
import { StreamerJwtAuthService } from './streamer-jwt-auth.service.js';
import { StreamerProfileAuthService } from './streamer-profile-auth.service.js';
import type { TwitchOAuthTokens, TwitchProfile } from './types/twitch-oauth.types.js';

export type { TwitchProfile, TwitchOAuthTokens } from './types/twitch-oauth.types.js';

/**
 * Фасад над подсервисами auth: стратегии Passport и WebSocket по-прежнему зависят от одного токена.
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly twitchStreamerAuth: TwitchStreamerAuthService,
    private readonly streamerJwt: StreamerJwtAuthService,
    private readonly streamerProfile: StreamerProfileAuthService,
  ) {}

  validateTwitchStreamer(
    profile: TwitchProfile,
    tokens: TwitchOAuthTokens,
    opts: { inviteToken?: string } = {},
  ) {
    return this.twitchStreamerAuth.validateTwitchStreamer(profile, tokens, opts);
  }

  decryptAccessToken(encrypted: string | null | undefined) {
    return this.streamerProfile.decryptAccessToken(encrypted);
  }

  decryptRefreshToken(encrypted: string | null | undefined) {
    return this.streamerProfile.decryptRefreshToken(encrypted);
  }

  login(streamer: Streamer, sessionId?: string) {
    return this.streamerJwt.login(streamer, sessionId);
  }

  validateJwtPayload(payload: { sub: string }) {
    return this.streamerJwt.validateJwtPayload(payload);
  }

  decodeSessionClaims(token: string | undefined) {
    return this.streamerJwt.decodeSessionClaims(token);
  }

  getProfileForClient(streamer: Streamer) {
    return this.streamerProfile.getProfileForClient(streamer);
  }
}
