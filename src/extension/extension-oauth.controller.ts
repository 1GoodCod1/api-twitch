import { Controller, Get, Query, Res, Session, Logger, BadRequestException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { ExtensionOAuthService } from './extension-oauth.service.js';
import { TwitchService } from '../twitch/twitch.service.js';

// Shape of the raw Twitch OAuth token response
interface TwitchTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

interface TwitchHelixUser {
  id: string;
  login: string;
  display_name: string;
  email?: string;
  profile_image_url?: string;
}

@Controller('auth/extension')
export class ExtensionOAuthController {
  private readonly logger = new Logger(ExtensionOAuthController.name);

  constructor(
    private readonly config: ConfigService,
    private readonly oauthService: ExtensionOAuthService,
    private readonly twitch: TwitchService,
  ) {}

  /**
   * Step 1 — streamer opens this in a popup from config.html.
   * Validates the extension JWT, stores channel_id in session, redirects to Twitch OAuth.
   */
  @Get('twitch')
  startOAuth(
    @Query('ext_token') extToken: string,
    @Query('opener_origin') openerOrigin: string,
    @Session() session: Record<string, unknown>,
    @Res() res: Response,
  ) {
    if (!extToken) throw new BadRequestException('ext_token required');

    const payload = this.oauthService.verifyExtToken(extToken);
    if (payload.role !== 'broadcaster') {
      throw new BadRequestException('Only broadcaster can authorize');
    }

    const state = randomBytes(16).toString('hex');
    session['ext_oauth_channel_id'] = payload.channel_id;
    session['ext_oauth_state'] = state;
    // Store opener origin — allowed only if it's from ext-twitch.tv
    if (openerOrigin && /^https:\/\/[a-z0-9]+\.ext-twitch\.tv$/.test(openerOrigin)) {
      session['ext_opener_origin'] = openerOrigin;
    }

    const clientId = this.config.getOrThrow<string>('TWITCH_CLIENT_ID');
    const redirectUri = this.config.getOrThrow<string>('TWITCH_EXT_REDIRECT_URI');
    const scopes = [
      'user:read:email',
      'channel:read:subscriptions',
      'moderator:read:followers',
      'channel:read:redemptions',
      'channel:manage:redemptions',
      'moderator:read:chatters',
    ].join('+');

    const authUrl =
      `https://id.twitch.tv/oauth2/authorize` +
      `?client_id=${clientId}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&response_type=code` +
      `&scope=${scopes}` +
      `&state=${state}`;

    res.redirect(authUrl);
  }

  /**
   * Step 2 — Twitch redirects here after the broadcaster approves scopes.
   * Exchanges code for tokens, upserts streamer, closes popup.
   */
  @Get('twitch/callback')
  async oauthCallback(
    @Query('code') code: string,
    @Query('error') error: string,
    @Query('state') state: string,
    @Session() session: Record<string, unknown>,
    @Res() res: Response,
  ) {
    if (error) {
      this.logger.warn(`Extension OAuth denied: ${error}`);
      return res.send(closePopupHtml('Extension authorization was denied.', false));
    }

    const channelId = session['ext_oauth_channel_id'] as string | undefined;
    const expectedState = session['ext_oauth_state'] as string | undefined;
    const openerOrigin = session['ext_opener_origin'] as string | undefined;
    if (!channelId || !expectedState) {
      return res.send(closePopupHtml('Session expired. Please try again.', false, openerOrigin));
    }
    if (!state || state !== expectedState) {
      this.logger.warn('Extension OAuth state mismatch — possible CSRF');
      return res.send(closePopupHtml('Invalid request. Please try again.', false, openerOrigin));
    }

    try {
      const tokens = await this.exchangeCode(code);
      const user = await this.fetchHelixUser(tokens.access_token);

      // Verify the authorizing user is actually the channel owner
      if (user.id !== channelId) {
        this.logger.warn(
          `Extension OAuth mismatch: ext channel_id=${channelId}, authorized user=${user.id}`,
        );
        return res.send(
          closePopupHtml(
            'Please authorize with the same account as the channel.',
            false,
            openerOrigin,
          ),
        );
      }

      await this.oauthService.upsertStreamerFromOAuth({
        channelId,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresIn: tokens.expires_in,
        profile: {
          login: user.login,
          displayName: user.display_name,
          email: user.email,
          profileImageUrl: user.profile_image_url,
        },
      });

      delete session['ext_oauth_channel_id'];
      delete session['ext_oauth_state'];
      delete session['ext_opener_origin'];
      return res.send(closePopupHtml('Connected successfully!', true, openerOrigin));
    } catch (err) {
      this.logger.error(`Extension OAuth callback error: ${String(err)}`);
      return res.send(
        closePopupHtml('Authorization failed. Please try again.', false, openerOrigin),
      );
    }
  }

  private async exchangeCode(code: string): Promise<TwitchTokenResponse> {
    const params = new URLSearchParams({
      client_id: this.config.getOrThrow('TWITCH_CLIENT_ID'),
      client_secret: this.config.getOrThrow('TWITCH_CLIENT_SECRET'),
      code,
      grant_type: 'authorization_code',
      redirect_uri: this.config.getOrThrow('TWITCH_EXT_REDIRECT_URI'),
    });

    const res = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!res.ok) {
      throw new Error(`Token exchange failed: ${res.status}`);
    }

    return res.json() as Promise<TwitchTokenResponse>;
  }

  private async fetchHelixUser(accessToken: string): Promise<TwitchHelixUser> {
    const res = await fetch('https://api.twitch.tv/helix/users', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Client-Id': this.config.getOrThrow('TWITCH_CLIENT_ID'),
      },
    });

    if (!res.ok) throw new Error(`Helix /users failed: ${res.status}`);

    const body = (await res.json()) as { data: TwitchHelixUser[] };
    const user = body.data[0];
    if (!user) throw new Error('No user in Helix response');
    return user;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Twitch extension config panels are served from *.ext-twitch.tv and the supervisor frame.
// We send to both known origins; if the opener is from a different origin the message is silently dropped.
const TWITCH_EXT_BASE_ORIGINS = [
  'https://supervisor.ext-twitch.tv',
  'https://extension-files.twitch.tv',
];

function closePopupHtml(message: string, success: boolean, openerOrigin?: string): string {
  // Keep wire message keys for backward compatibility with deployed Twitch Extension bundles.
  const msgKey = success ? 'vibeloot_oauth_complete' : 'vibeloot_oauth_failed';
  const targets = [...TWITCH_EXT_BASE_ORIGINS];
  if (openerOrigin) targets.push(openerOrigin);
  const targetsJson = JSON.stringify(targets);
  return `<!doctype html>
<html>
<head><title>1MP Studio</title></head>
<body style="font-family:sans-serif;text-align:center;padding:40px;background:#0e0f13;color:#efeff1">
  <p style="font-size:20px">${success ? '✅' : '❌'} ${escapeHtml(message)}</p>
  <script>
    var msg = ${JSON.stringify(msgKey)};
    var targets = ${targetsJson};
    targets.forEach(function(origin) {
      try { window.opener?.postMessage(msg, origin); } catch(e) {}
    });
    setTimeout(() => window.close(), 1500);
  </script>
</body>
</html>`;
}
