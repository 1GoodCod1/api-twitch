import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import jwt from 'jsonwebtoken';

export type PubSubEvent =
  | { type: 'giveaway_started'; giveaway: { id: string; title: string; participantsCount: number; durationSeconds: number; startedAt: string; endsAt: string; status?: 'ACTIVE' | 'ENDED'; currentWinner?: unknown }; joinCommand: string; entryMode?: 'keyword' | 'any_message' }
  | { type: 'participant_added'; count: number; userId?: string }
  | { type: 'giveaway_ended'; winnerId: string; winnerDisplayName: string }
  | { type: 'giveaway_winners_drawn'; winners: { twitchUserId: string; displayName: string }[] }
  | { type: 'winner_rerolled'; removedTwitchUserId: string; newWinnerId: string; newWinnerDisplayName: string }
  | { type: 'giveaway_cancelled' };

@Injectable()
export class ExtensionPubSubService {
  private readonly logger = new Logger(ExtensionPubSubService.name);
  private readonly secret: Buffer;
  private readonly clientId: string;

  // Leading-edge throttle: fire immediately on first call, hold subsequent calls for THROTTLE_MS.
  // After the hold, send one trailing broadcast with the latest event.
  // This keeps Twitch's 1 req/s limit while minimising perceived latency for viewers.
  private readonly THROTTLE_MS = 1_000;
  private readonly lastBroadcast = new Map<string, number>();
  private readonly trailingTimer = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly trailingEvent = new Map<string, PubSubEvent>();

  constructor(private readonly config: ConfigService) {
    const raw = this.config.getOrThrow<string>('TWITCH_EXT_SECRET');
    this.secret = Buffer.from(raw, 'base64');
    this.clientId = this.config.getOrThrow<string>('TWITCH_EXT_CLIENT_ID');
  }

  /**
   * Broadcast a PubSub event to all viewers on a channel.
   * Leading-edge throttle: first event fires immediately, any further events within
   * THROTTLE_MS are collapsed into a single trailing broadcast at the end of the window.
   * Twitch enforces ≤1 broadcast/sec/channel; this satisfies that limit with minimal delay.
   */
  broadcast(channelId: string, event: PubSubEvent): void {
    const last = this.lastBroadcast.get(channelId) ?? 0;
    const elapsed = Date.now() - last;

    if (elapsed >= this.THROTTLE_MS) {
      // Leading edge — send immediately and start a new window.
      this.lastBroadcast.set(channelId, Date.now());
      void this.sendBroadcast(channelId, event);
    } else {
      // Within throttle window — queue as trailing broadcast (overwrite with latest).
      this.trailingEvent.set(channelId, event);
      if (!this.trailingTimer.has(channelId)) {
        const remaining = this.THROTTLE_MS - elapsed;
        const timer = setTimeout(() => {
          this.trailingTimer.delete(channelId);
          const latest = this.trailingEvent.get(channelId);
          this.trailingEvent.delete(channelId);
          if (latest) {
            this.lastBroadcast.set(channelId, Date.now());
            void this.sendBroadcast(channelId, latest);
          }
        }, remaining);
        this.trailingTimer.set(channelId, timer);
      }
    }
  }

  private buildServerToken(channelId: string): string {
    const payload = {
      exp: Math.floor(Date.now() / 1000) + 60,
      user_id: channelId,
      role: 'external',
      channel_id: channelId,
      pubsub_perms: { send: ['broadcast'] },
    };
    return jwt.sign(payload, this.secret, { algorithm: 'HS256' });
  }

  private async sendBroadcast(channelId: string, event: PubSubEvent): Promise<void> {
    const message = JSON.stringify(event);
    if (message.length > 5120) {
      this.logger.warn(`PubSub message too large (${message.length} bytes) for channel ${channelId}`);
      return;
    }

    const token = this.buildServerToken(channelId);

    try {
      const res = await fetch('https://api.twitch.tv/helix/extensions/pubsub', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Client-Id': this.clientId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          target: ['broadcast'],
          broadcaster_id: channelId,
          is_global_broadcast: false,
          message,
        }),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        this.logger.warn(`PubSub broadcast failed ${res.status} for channel ${channelId}: ${text}`);
      } else {
        this.logger.log(`PubSub broadcast OK to channel ${channelId}: ${message.slice(0, 100)}`);
      }
    } catch (err) {
      this.logger.error(`PubSub broadcast error for channel ${channelId}: ${String(err)}`);
    }
  }
}
