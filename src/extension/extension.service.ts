import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { RedisService } from '../redis/redis.service.js';
import type { Streamer } from '@prisma/client';

const STREAMER_CACHE_TTL = 300; // 5 min — streamer record changes rarely (OAuth re-auth, name change)

@Injectable()
export class ExtensionService {
  private readonly logger = new Logger(ExtensionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly twitchService: TwitchService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Returns streamer by channelId from JWT.
   * Cached in Redis for 5 min — called on every extension request (6+ endpoints).
   */
  async findStreamerByChannelId(channelId: string): Promise<Streamer | null> {
    const cacheKey = `ext:streamer:${channelId}`;
    const raw = await this.redis.get(cacheKey);
    if (raw) {
      try {
        return JSON.parse(raw) as Streamer;
      } catch {
        /* fallthrough */
      }
    }
    const streamer = await this.prisma.streamer.findUnique({
      where: { twitchChannelId: channelId },
    });
    if (streamer) {
      void this.redis.set(cacheKey, JSON.stringify(streamer), STREAMER_CACHE_TTL);
    }
    return streamer;
  }

  /** Call after OAuth re-auth or token refresh so the next request gets fresh data. */
  invalidateStreamerCache(channelId: string): void {
    void this.redis.del(`ext:streamer:${channelId}`);
  }

  async getStreamerStatus(channelId: string): Promise<{
    registered: boolean;
    oauthConnected: boolean;
    channelId: string;
  }> {
    const streamer = await this.findStreamerByChannelId(channelId);
    return { registered: !!streamer, oauthConnected: !!streamer?.accessToken, channelId };
  }

  async disconnectStreamer(channelId: string): Promise<void> {
    const streamer = await this.findStreamerByChannelId(channelId);
    if (!streamer) return;
    await this.prisma.streamer.update({
      where: { id: streamer.id },
      data: { accessToken: '', refreshToken: '' },
    });
    this.invalidateStreamerCache(channelId);
  }

  async getChannelPublicInfo(channelId: string) {
    try {
      const user = await this.twitchService.getProfileImageUrlByUserId(channelId);
      return { profileImageUrl: user };
    } catch (err) {
      this.logger.warn(`Could not fetch channel info for ${channelId}: ${String(err)}`);
      return null;
    }
  }
}
