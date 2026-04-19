import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import type { Streamer } from '@prisma/client';
import { StreamersService } from '../streamers/streamers.service.js';
import type { StreamerAccessJwtPayload } from './types/streamer-access-jwt.types.js';

@Injectable()
export class StreamerJwtAuthService {
  constructor(
    private jwtService: JwtService,
    private streamersService: StreamersService,
  ) {}

  async login(streamer: Streamer, sessionId?: string) {
    const payload = {
      sub: streamer.id,
      twitchChannelId: streamer.twitchChannelId,
      username: streamer.twitchUsername,
      role: streamer.role ?? 'STREAMER',
      jti: sessionId || this.generateSessionId(),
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

  decodeSessionClaims(
    token: string | undefined,
  ): Pick<StreamerAccessJwtPayload, 'sub' | 'jti'> | null {
    if (!token) return null;
    const decoded = this.jwtService.decode(token);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    const o = decoded as Record<string, unknown>;
    const sub = o.sub;
    const jti = o.jti;
    if (typeof sub !== 'string' || typeof jti !== 'string') return null;
    return { sub, jti };
  }
}
