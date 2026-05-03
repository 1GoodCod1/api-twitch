import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import type { User } from '@prisma/client';
import { UsersService } from '../users/users.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import type { TwitchProfile, TwitchOAuthTokens } from './types/twitch-oauth.types.js';
import { VIEWER_SESSION_COOKIE, DEFAULT_VIEWER_SESSION_MAX_AGE_SEC } from './constants.js';
import type { Response, Request } from 'express';
import { TwitchService } from '../twitch/twitch.service.js';
import { TwitchStreamerAuthService } from './twitch-streamer-auth.service.js';
import { AuthSessionFlowService } from './auth-session-flow.service.js';
import { RedisService } from '../redis/redis.service.js';
import { isStreamerAffiliateBypassLogin } from './utils/streamer-affiliate-bypass.util.js';

export interface ViewerJwtPayload {
  sub: string;
  twitchUserId: string;
  username: string;
  type: 'viewer';
}

@Injectable()
export class ViewerAuthService {
  private readonly sessionMaxAgeSec: number;

  constructor(
    private jwtService: JwtService,
    private usersService: UsersService,
    private cryptoService: CryptoService,
    private configService: ConfigService,
    private twitchService: TwitchService,
    private twitchStreamerAuth: TwitchStreamerAuthService,
    private authSessionFlow: AuthSessionFlowService,
    private redisService: RedisService,
  ) {
    const raw = configService.get<string>('VIEWER_SESSION_EXPIRES_IN') || '7d';
    this.sessionMaxAgeSec = this.parseDuration(raw);
  }

  private parseDuration(value: string): number {
    const match = value.trim().toLowerCase().match(/^(\d+)(d|h|m|s)$/);
    if (!match) return DEFAULT_VIEWER_SESSION_MAX_AGE_SEC;
    const n = parseInt(match[1], 10);
    const unit = match[2];
    if (unit === 'd') return n * 24 * 60 * 60;
    if (unit === 'h') return n * 60 * 60;
    if (unit === 'm') return n * 60;
    return n;
  }

  async upsertViewer(profile: TwitchProfile, tokens: TwitchOAuthTokens): Promise<User> {
    const expiresAt = new Date();
    expiresAt.setSeconds(expiresAt.getSeconds() + tokens.expires_in);

    const encryptedAt = this.cryptoService.encrypt(tokens.access_token);
    const encryptedRt = this.cryptoService.encrypt(tokens.refresh_token);

    let user = await this.usersService.findByTwitchId(profile.id);

    const scopes =
      tokens.scope?.trim() ||
      undefined;

    if (!user) {
      user = await this.usersService.create({
        twitchUserId: profile.id,
        twitchUsername: profile.login,
        twitchAvatar: profile.profile_image_url,
        email: profile.email,
        accessToken: encryptedAt,
        refreshToken: encryptedRt,
        tokenExpiresAt: expiresAt,
        ...(scopes ? { scopes } : {}),
      });
    } else {
      user = await this.usersService.update(user.id, {
        twitchUsername: profile.login,
        twitchAvatar: profile.profile_image_url,
        email: profile.email || user.email,
        accessToken: encryptedAt,
        refreshToken: encryptedRt,
        tokenExpiresAt: expiresAt,
        ...(scopes !== undefined ? { scopes } : {}),
      });
    }

    return user;
  }

  private isAdminTwitchId(twitchChannelId: string): boolean {
    const ids = this.configService.get<string>('ADMIN_TWITCH_IDS');
    if (!ids) return false;
    return ids
      .split(',')
      .map((s) => s.trim())
      .includes(twitchChannelId);
  }

  private viewerTokenExpiresInSec(user: User): number {
    if (!user.tokenExpiresAt) return 86400;
    const sec = Math.floor((user.tokenExpiresAt.getTime() - Date.now()) / 1000);
    return sec > 60 ? sec : 86400;
  }

  /**
   * Affiliate/Partner или админ после viewer OAuth: выдать сессию стримера и открыть стримерский дашборд.
   * Токены Twitch — от viewer-scopes; для полных стримерских scope пользователю нужен отдельный вход «как стример».
   */
  async tryPromoteToStreamerSessionIfEligible(
    viewer: User,
    ctx: { ip: string; userAgent: string },
  ): Promise<{
    accessToken: string;
    refreshToken: string;
    atMaxAgeSec: number;
    rtMaxAgeSec: number;
  } | null> {
    if (!viewer.accessToken?.trim() || !viewer.refreshToken?.trim()) return null;

    let accessPlain: string;
    let refreshPlain: string;
    try {
      accessPlain = this.cryptoService.decrypt(viewer.accessToken);
      refreshPlain = this.cryptoService.decrypt(viewer.refreshToken);
    } catch {
      return null;
    }

    const isAdmin = this.isAdminTwitchId(viewer.twitchUserId);
    let broadcasterType: 'affiliate' | 'partner' | undefined;
    if (!isAdmin) {
      let bt = await this.twitchService.getBroadcasterTypeByHelixUserId(viewer.twitchUserId);
      /** `null` = app token/сеть/ошибка — не смешиваем со «зритель»; пробуем тот же Helix под OAuth-токеном входа. */
      if (bt === null) {
        const cur = await this.twitchService.getCurrentUser(accessPlain);
        if (cur?.id === viewer.twitchUserId.trim()) {
          bt =
            cur.broadcaster_type === 'affiliate' || cur.broadcaster_type === 'partner'
              ? cur.broadcaster_type
              : '';
        }
      }
      const helixOk = bt === 'affiliate' || bt === 'partner';
      const loginBypass = isStreamerAffiliateBypassLogin(this.configService, viewer.twitchUsername);
      let allowPromote = helixOk || loginBypass;
      if (!allowPromote) {
        allowPromote = await this.twitchService.isNonAffiliateAllowedByBroadcastActivity(
          viewer.twitchUserId.trim(),
        );
      }
      if (!allowPromote) return null;

      broadcasterType = helixOk && bt === 'partner' ? 'partner' : 'affiliate';
    }

    const expiresIn = this.viewerTokenExpiresInSec(viewer);
    const tokens: TwitchOAuthTokens = {
      access_token: accessPlain,
      refresh_token: refreshPlain,
      expires_in: expiresIn,
      ...(viewer.scopes?.trim() ? { scope: viewer.scopes.trim() } : {}),
    };

    const profile: TwitchProfile = {
      id: viewer.twitchUserId,
      login: viewer.twitchUsername,
      display_name: viewer.twitchUsername,
      email: viewer.email ?? undefined,
      profile_image_url: viewer.twitchAvatar ?? undefined,
      ...(broadcasterType ? { broadcaster_type: broadcasterType } : {}),
    };

    try {
      const streamer = await this.twitchStreamerAuth.validateTwitchStreamer(profile, tokens);
      const session = await this.authSessionFlow.establishSessionAfterOAuth(streamer, ctx);
      return {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        atMaxAgeSec: session.atMaxAgeSec,
        rtMaxAgeSec: session.rtMaxAgeSec,
      };
    } catch {
      return null;
    }
  }

  issueSessionToken(user: User): string {
    const payload: ViewerJwtPayload = {
      sub: user.id,
      twitchUserId: user.twitchUserId,
      username: user.twitchUsername,
      type: 'viewer',
    };
    return this.jwtService.sign(payload, { expiresIn: this.sessionMaxAgeSec as never });
  }

  verifySessionToken(token: string): ViewerJwtPayload {
    const payload = this.jwtService.verify<ViewerJwtPayload>(token);
    if (payload.type !== 'viewer') {
      throw new UnauthorizedException('Invalid token type');
    }
    return payload;
  }

  isProduction(configService: ConfigService): boolean {
    return configService.get<boolean>('app.isProd') ?? false;
  }

  applyViewerSessionCookie(res: Response, token: string, isProd: boolean): void {
    res.cookie(VIEWER_SESSION_COOKIE, token, {
      httpOnly: true,
      secure: isProd,
      sameSite: isProd ? 'strict' : 'lax',
      path: '/',
      maxAge: this.sessionMaxAgeSec * 1000,
    });
  }

  clearViewerSessionCookie(res: Response): void {
    res.clearCookie(VIEWER_SESSION_COOKIE, { path: '/' });
  }

  extractTokenFromCookie(req: Request): string | undefined {
    return req.cookies?.[VIEWER_SESSION_COOKIE];
  }

  async getViewerProfile(userId: string) {
    const user = await this.usersService.findById(userId);
    if (!user) throw new UnauthorizedException();
    return {
      id: user.id,
      twitchUserId: user.twitchUserId,
      twitchUsername: user.twitchUsername,
      twitchAvatar: user.twitchAvatar,
      email: user.email,
    };
  }
}
