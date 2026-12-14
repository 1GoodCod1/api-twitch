import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { ViewerAuthService } from '../viewer-auth.service.js';
import { TwitchService } from '../../twitch/twitch.service.js';
import { createRequire } from 'node:module';
import type { Request } from 'express';

const require = createRequire(import.meta.url);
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
  };
}

@Injectable()
export class TwitchViewerStrategy extends PassportStrategy(OAuth2Strategy, 'twitch-viewer', 6) {
  private readonly logger = new Logger(TwitchViewerStrategy.name);

  constructor(
    private configService: ConfigService,
    private viewerAuthService: ViewerAuthService,
    private twitchService: TwitchService,
  ) {
    super({
      authorizationURL: 'https://id.twitch.tv/oauth2/authorize',
      tokenURL: 'https://id.twitch.tv/oauth2/token',
      clientID: configService.getOrThrow<string>('TWITCH_CLIENT_ID'),
      clientSecret: configService.getOrThrow<string>('TWITCH_CLIENT_SECRET'),
      callbackURL: configService.getOrThrow<string>('TWITCH_VIEWER_REDIRECT_URI'),
      scope: ['user:read:email', 'user:read:follows'],
      state: true,
      passReqToCallback: true,
    });
  }

  async userProfile(
    accessToken: string,
    done: (err?: Error | null, profile?: TwitchProfile) => void,
  ): Promise<void> {
    try {
      const user = await this.twitchService.getCurrentUser(accessToken);
      if (!user) {
        return done(new UnauthorizedException('Failed to fetch Twitch profile'), undefined);
      }
      done(null, {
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
        },
      });
    } catch (err: unknown) {
      done(
        new UnauthorizedException(
          `Failed to fetch viewer profile: ${err instanceof Error ? err.message : err}`,
        ),
        undefined,
      );
    }
  }

  async validate(
    _req: Request,
    accessToken: string,
    refreshToken: string,
    params: { expires_in?: number; scope?: string | string[] } | undefined,
    profile: TwitchProfile,
  ) {
    try {
      const rawId = profile.id?.trim() || '' || profile._json?.id?.trim() || '';

      const expiresIn =
        typeof params?.expires_in === 'number' && params.expires_in > 0 ? params.expires_in : 86400;

      const scopeRaw = params?.scope;
      const scopeStr =
        typeof scopeRaw === 'string'
          ? scopeRaw.trim()
          : Array.isArray(scopeRaw)
            ? scopeRaw.map(String).join(' ').trim()
            : '';

      const user = await this.viewerAuthService.upsertViewer(
        {
          id: rawId,
          login: profile.username,
          display_name: profile.displayName,
          email: profile.email,
          profile_image_url: profile._json?.profile_image_url,
        },
        {
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: expiresIn,
          ...(scopeStr ? { scope: scopeStr } : {}),
        },
      );

      return user;
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`validateTwitchViewer failed: ${msg}`);
      throw new UnauthorizedException('Failed to validate Twitch viewer');
    }
  }
}
