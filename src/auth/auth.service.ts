import { Injectable } from '@nestjs/common';
import { TwitchStreamerAuthService } from './twitch-streamer-auth.service.js';
import { StreamerJwtAuthService } from './streamer-jwt-auth.service.js';
import { StreamerProfileAuthService } from './streamer-profile-auth.service.js';
import type { TwitchOAuthTokens, TwitchProfile } from './types/twitch-oauth.types.js';
import type { StreamerWithSessionActor } from './types/streamer-access-jwt.types.js';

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
    preferAssistant?: boolean,
  ) {
    return this.twitchStreamerAuth.validateTwitchStreamer(profile, tokens, preferAssistant);
  }

  decryptAccessToken(encrypted: string | null | undefined) {
    return this.streamerProfile.decryptAccessToken(encrypted);
  }

  decryptRefreshToken(encrypted: string | null | undefined) {
    return this.streamerProfile.decryptRefreshToken(encrypted);
  }

  login(streamer: StreamerWithSessionActor, sessionId?: string) {
    return this.streamerJwt.login(streamer, sessionId);
  }

  validateJwtPayload(payload: {
    sub: string;
    actorRole?: 'OWNER' | 'ASSISTANT';
    actorTwitchId?: string;
  }) {
    return this.streamerJwt.validateJwtPayload(payload);
  }

  decodeSessionClaims(token: string | undefined) {
    return this.streamerJwt.decodeSessionClaims(token);
  }

  getProfileForClient(streamer: StreamerWithSessionActor) {
    return this.streamerProfile.getProfileForClient(streamer);
  }
}
