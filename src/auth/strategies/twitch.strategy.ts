import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { AuthService } from '../auth.service.js';
import { createRequire } from 'node:module';
import { TwitchService } from '../../twitch/twitch.service.js';
import type { Request } from 'express';

const require = createRequire(import.meta.url);
// passport-oauth2: `export =` (CJS) — надёжнее подключить через require из ESM.
const OAuth2Strategy = require('passport-oauth2');

interface TwitchProfile {
  provider: string;
  id: string;
  username: string;
  displayName: string;
  email?: string;
  _raw: string;
  _json: {
    id: string;
    login: string;
    display_name: string;
    email?: string;
    profile_image_url?: string;
    broadcaster_type?: '' | 'affiliate' | 'partner';
  };
}

/**
 * callbackArity: 6 обязателен: у Nest verify-обёртка с `(...params) =>` имеет length 0, и passport-oauth2
 * ошибочно выбирает 5-аргументный вызов — тогда 4-й аргумент это profile, 5-й это done, а наш validate
 * воспринимал profile как token params и done как profile → пустой twitch id.
 */
@Injectable()
export class TwitchStrategy extends PassportStrategy(OAuth2Strategy, 'twitch', 6) {
  private readonly logger = new Logger(TwitchStrategy.name);

  constructor(
    private configService: ConfigService,
    private authService: AuthService,
    private twitchService: TwitchService,
  ) {
    super({
      authorizationURL: 'https://id.twitch.tv/oauth2/authorize',
      tokenURL: 'https://id.twitch.tv/oauth2/token',
      clientID: configService.getOrThrow<string>('TWITCH_CLIENT_ID'),
      clientSecret: configService.getOrThrow<string>('TWITCH_CLIENT_SECRET'),
      callbackURL: configService.getOrThrow<string>('TWITCH_REDIRECT_URI'),
      scope: [
        'user:read:email',
        'user:read:follows',
        'channel:read:subscriptions',
        'moderator:read:followers',
        'channel:read:redemptions',
        'channel:manage:redemptions',
        'moderation:read',
        // Список зрителей в чате — для watchtime (Helix Get Chatters)
        'moderator:read:chatters',
      ],
      state: true,
      passReqToCallback: true,
    });
  }

  /**
   * Переопределяем получение профиля через Twitch Helix API.
   */
  async userProfile(
    accessToken: string,
    done: (err?: Error | null, profile?: TwitchProfile) => void,
  ): Promise<void> {
    try {
      const user = await this.twitchService.getCurrentUser(accessToken);
      if (!user) {
        return done(
          new UnauthorizedException('Failed to fetch user profile from Twitch'),
          undefined,
        );
      }

      const profile: TwitchProfile = {
        provider: 'twitch',
        id: user.id,
        username: user.login,
        displayName: user.display_name,
        email: user.email,
        _raw: JSON.stringify(user),
        _json: {
          id: user.id,
          login: user.login,
          display_name: user.display_name,
          email: user.email,
          profile_image_url: user.profile_image_url,
          broadcaster_type: user.broadcaster_type,
        },
      };

      done(null, profile);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      done(new UnauthorizedException(`Failed to fetch user profile: ${msg}`), undefined);
    }
  }

  async validate(
    req: Request,
    accessToken: string,
    refreshToken: string,
    params: { expires_in?: number } | undefined,
    profile: TwitchProfile,
  ) {
    try {
      const rawId =
        (profile.id != null && `${profile.id}`.trim() !== '' ? String(profile.id).trim() : '') ||
        (profile._json?.id != null && `${profile._json.id}`.trim() !== ''
          ? String(profile._json.id).trim()
          : '');
      const twitchProfile = {
        id: rawId,
        login: profile.username,
        display_name: profile.displayName,
        email: profile.email,
        profile_image_url: profile._json?.profile_image_url,
        broadcaster_type: profile._json?.broadcaster_type,
      };

      const expiresIn =
        typeof params?.expires_in === 'number' && params.expires_in > 0 ? params.expires_in : 86400;

      const tokens = {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: expiresIn,
      };

      const preferAssistant = req.cookies?.['oauth_origin'] === 'assistant';
      const streamer = await this.authService.validateTwitchStreamer(
        twitchProfile,
        tokens,
        preferAssistant,
      );

      return {
        ...streamer,
        access_token: accessToken,
      };
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`validateTwitchStreamer failed: ${msg}`);
      throw new UnauthorizedException('Failed to validate Twitch user');
    }
  }
}
