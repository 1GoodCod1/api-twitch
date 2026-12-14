import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Streamer } from '@prisma/client';
import { StreamersService } from '../streamers/streamers.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { StreamerAssistantService } from './streamer-assistant.service.js';
import {
  FULL_ASSISTANT_PERMISSIONS,
  type StreamerAccessJwtPayload,
  type StreamerWithSessionActor,
} from './types/streamer-access-jwt.types.js';
import { parseAccessTokenExpiry, parseRefreshTokenExpiry } from './constants.js';
import { isStreamerAffiliateBypassLogin } from './utils/streamer-affiliate-bypass.util.js';

export interface RefreshTokenPayload {
  sub: string;
  jti: string;
  type: 'refresh';
  actorRole?: 'OWNER' | 'ASSISTANT';
  actorTwitchId?: string;
}

@Injectable()
export class StreamerJwtAuthService {
  private readonly logger = new Logger(StreamerJwtAuthService.name);
  private readonly atExpiresIn: string;
  private readonly rtExpiresIn: string;
  /** Снижаем число запросов к Twitch при JwtStrategy и refresh */
  private readonly broadcasterCache = new Map<
    string,
    { bt: '' | 'affiliate' | 'partner' | null; expiresAt: number }
  >();
  private static readonly BROADCASTER_CACHE_MS = 120_000;

  constructor(
    private jwtService: JwtService,
    private streamersService: StreamersService,
    private configService: ConfigService,
    private twitchService: TwitchService,
    private assistantService: StreamerAssistantService,
  ) {
    this.atExpiresIn = configService.get<string>('AT_EXPIRES_IN') || '15m';
    this.rtExpiresIn = configService.get<string>('RT_EXPIRES_IN') || '7d';
  }

  getAtMaxAgeSec(): number {
    return parseAccessTokenExpiry(this.atExpiresIn);
  }

  getRtMaxAgeSec(): number {
    return parseRefreshTokenExpiry(this.rtExpiresIn);
  }

  sessionOwnerKeyForStreamer(streamer: StreamerWithSessionActor): string {
    const actor = streamer.__sessionActor;
    if (actor?.isAssistant) {
      return this.assistantService.assistantSessionOwnerKey(streamer.id, actor.twitchUserId);
    }
    return streamer.id;
  }

  login(streamer: StreamerWithSessionActor, sessionId?: string) {
    const jti = sessionId || this.generateSessionId();
    const actor = streamer.__sessionActor;

    const atPayload: StreamerAccessJwtPayload = {
      sub: streamer.id,
      twitchChannelId: streamer.twitchChannelId,
      username: streamer.twitchUsername,
      role: streamer.role ?? 'STREAMER',
      jti,
      actorRole: actor?.isAssistant ? 'ASSISTANT' : 'OWNER',
      actorTwitchId: actor?.isAssistant ? actor.twitchUserId : streamer.twitchChannelId,
      actorUsername: actor?.isAssistant ? actor.twitchUsername : streamer.twitchUsername,
      actorDisplayName: actor?.isAssistant ? actor.displayName : streamer.twitchChannelName,
      actorAvatar: actor?.isAssistant ? actor.twitchAvatar : streamer.twitchAvatar,
    };

    const rtPayload: RefreshTokenPayload = {
      sub: streamer.id,
      jti,
      type: 'refresh',
      actorRole: actor?.isAssistant ? 'ASSISTANT' : 'OWNER',
      actorTwitchId: actor?.isAssistant ? actor.twitchUserId : streamer.twitchChannelId,
    };

    const access_token = this.jwtService.sign(atPayload, { expiresIn: this.atExpiresIn as never });
    const refresh_token = this.jwtService.sign(rtPayload, { expiresIn: this.rtExpiresIn as never });

    return {
      access_token,
      refresh_token,
      jti,
      streamer: {
        id: streamer.id,
        twitchChannelId: streamer.twitchChannelId,
        twitchChannelName: streamer.twitchChannelName,
        twitchUsername: streamer.twitchUsername,
        twitchAvatar: streamer.twitchAvatar,
        profileImageUrl: streamer.twitchAvatar ?? undefined,
        displayName: streamer.twitchChannelName ?? undefined,
        role: streamer.role ?? 'STREAMER',
        accessRole: actor?.isAssistant ? ('ASSISTANT' as const) : ('OWNER' as const),
        actor: actor ?? null,
        permissions: actor?.isAssistant
          ? { ...actor.permissions }
          : { ...FULL_ASSISTANT_PERMISSIONS },
      },
    };
  }

  private generateSessionId(): string {
    return randomUUID();
  }

  private isAdminTwitchId(twitchChannelId: string): boolean {
    const ids = this.configService.get<string>('ADMIN_TWITCH_IDS');
    if (!ids) return false;
    return ids
      .split(',')
      .map((s) => s.trim())
      .includes(twitchChannelId);
  }

  private async getCachedBroadcasterType(
    twitchChannelId: string,
  ): Promise<'' | 'affiliate' | 'partner' | null> {
    const now = Date.now();
    const hit = this.broadcasterCache.get(twitchChannelId);
    if (hit && hit.expiresAt > now) return hit.bt;
    const bt = await this.twitchService.getBroadcasterTypeByHelixUserId(twitchChannelId);
    this.broadcasterCache.set(twitchChannelId, {
      bt,
      expiresAt: now + StreamerJwtAuthService.BROADCASTER_CACHE_MS,
    });
    return bt;
  }

  async assertEligibleForStreamerSession(streamer: Streamer): Promise<void> {
    const twitchId = `${streamer.twitchChannelId ?? ''}`.trim();
    if (!twitchId) {
      throw new UnauthorizedException('Invalid streamer Twitch id');
    }
    if (this.isAdminTwitchId(twitchId)) return;
    if (isStreamerAffiliateBypassLogin(this.configService, streamer.twitchUsername)) return;

    const bt = await this.getCachedBroadcasterType(twitchId);
    if (bt === null) {
      this.logger.debug(
        `Broadcaster eligibility skipped (Twitch unavailable): twitchId=${twitchId}`,
      );
      return;
    }
    if (bt !== 'affiliate' && bt !== 'partner') {
      const okByActivity =
        await this.twitchService.isNonAffiliateAllowedByBroadcastActivity(twitchId);
      if (!okByActivity) {
        throw new UnauthorizedException(
          'Twitch Affiliate or Partner required for streamer dashboard — use viewer sign-in.',
        );
      }
    }
  }

  async validateJwtPayload(payload: {
    sub: string;
    actorRole?: 'OWNER' | 'ASSISTANT';
    actorTwitchId?: string;
  }): Promise<StreamerWithSessionActor> {
    const streamer = await this.streamersService.findById(payload.sub);
    if (!streamer || !streamer.isActive) {
      throw new UnauthorizedException();
    }

    await this.assertEligibleForStreamerSession(streamer);

    if (payload.actorRole === 'ASSISTANT') {
      if (!payload.actorTwitchId) {
        throw new UnauthorizedException('Missing assistant Twitch ID');
      }
      const assistant = await this.assistantService.getRawForStreamer(streamer.id);
      if (!assistant || assistant.twitchUserId !== payload.actorTwitchId) {
        throw new UnauthorizedException('Доступ ассистента был отозван стримером');
      }
      return {
        ...streamer,
        __sessionActor: this.assistantService.toSessionActor(assistant),
      };
    }

    return streamer;
  }

  verifyRefreshToken(token: string): RefreshTokenPayload {
    const payload = this.jwtService.verify<RefreshTokenPayload>(token);
    if (payload.type !== 'refresh') {
      throw new UnauthorizedException('Invalid token type');
    }
    return payload;
  }

  decodeSessionClaims(
    token: string | undefined,
  ): Pick<StreamerAccessJwtPayload, 'sub' | 'jti' | 'actorRole' | 'actorTwitchId'> | null {
    if (!token) return null;
    const decoded = this.jwtService.decode(token);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    const o = decoded as Record<string, unknown>;
    const sub = o.sub;
    const jti = o.jti;
    if (typeof sub !== 'string' || typeof jti !== 'string') return null;
    return {
      sub,
      jti,
      actorRole: o.actorRole === 'ASSISTANT' ? 'ASSISTANT' : 'OWNER',
      actorTwitchId: typeof o.actorTwitchId === 'string' ? o.actorTwitchId : undefined,
    };
  }
}
