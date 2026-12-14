import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import jwt from 'jsonwebtoken';

export type PubSubEvent =
  | {
      type: 'giveaway_started';
      giveaway: {
        id: string;
        title: string;
        participantsCount: number;
        durationSeconds: number;
        startedAt: string;
        endsAt: string;
        status?: 'ACTIVE' | 'ENDED';
        currentWinner?: unknown;
      };
      joinCommand: string;
      entryMode?: 'keyword' | 'any_message';
    }
  /** `userId` оставлен для обратной совместимости со старыми клиентами; новые читают `userIds[]`. */
  | { type: 'participant_added'; count: number; userId?: string; userIds?: string[] }
  | { type: 'giveaway_ended'; winnerId: string; winnerDisplayName: string }
  | {
      type: 'giveaway_winners_drawn';
      winners: {
        twitchUserId: string;
        displayName: string;
        wonAt?: string | null;
        responseDeadline?: string | null;
      }[];
    }
  | {
      type: 'winner_rerolled';
      removedTwitchUserId: string;
      newWinnerId: string;
      newWinnerDisplayName: string;
      newWinnerWonAt?: string | null;
      newWinnerResponseDeadline?: string | null;
    }
  | { type: 'giveaway_cancelled' };

/** Cap on userIds array per broadcast — keeps message under 5KB Twitch limit
 *  (≈25 chars per ID + JSON overhead → 150 IDs ≈ 4.2KB). */
const PARTICIPANT_USERIDS_CAP = 150;

@Injectable()
export class ExtensionPubSubService implements OnModuleDestroy {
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
  // Broadcast fetch timeout (ms)
  private readonly FETCH_TIMEOUT_MS = 5_000;
  // Clean up Map entries for channels inactive for more than 10 minutes
  private readonly CLEANUP_INTERVAL_MS = 5 * 60_000;
  private readonly STALE_AFTER_MS = 10 * 60_000;
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly config: ConfigService) {
    const raw = this.config.getOrThrow<string>('TWITCH_EXT_SECRET');
    this.secret = Buffer.from(raw, 'base64');
    this.clientId = this.config.getOrThrow<string>('TWITCH_EXT_CLIENT_ID');

    this.cleanupTimer = setInterval(() => {
      const cutoff = Date.now() - this.STALE_AFTER_MS;
      for (const [channelId, ts] of this.lastBroadcast) {
        if (ts < cutoff && !this.trailingTimer.has(channelId)) {
          this.lastBroadcast.delete(channelId);
          this.trailingEvent.delete(channelId);
        }
      }
    }, this.CLEANUP_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.cleanupTimer);
    for (const timer of this.trailingTimer.values()) {
      clearTimeout(timer);
    }
    this.trailingTimer.clear();
    this.trailingEvent.clear();
    this.lastBroadcast.clear();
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
      // Within throttle window — queue trailing.
      // For participant_added: MERGE userIds across calls (so each viewer's join is delivered to them
      //   even when many people join in the same throttle window).
      // For other events: overwrite with latest (terminal events, no merge semantics).
      const merged = this.mergeTrailingEvent(channelId, event);
      this.trailingEvent.set(channelId, merged);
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

  /** Merges a new event with whatever is already queued for this channel.
   *  - participant_added + participant_added: take latest count, concatenate userIds (deduped, capped).
   *  - any other combination: new event replaces previous (terminal events take precedence).
   *  Read-only; returns the value to store. */
  private mergeTrailingEvent(channelId: string, incoming: PubSubEvent): PubSubEvent {
    const prev = this.trailingEvent.get(channelId);
    if (!prev || incoming.type !== 'participant_added' || prev.type !== 'participant_added') {
      return incoming;
    }
    const seen = new Set<string>();
    const collect = (ev: PubSubEvent & { type: 'participant_added' }): void => {
      if (ev.userId) seen.add(ev.userId);
      if (Array.isArray(ev.userIds)) {
        for (const id of ev.userIds) {
          if (typeof id === 'string' && id) seen.add(id);
        }
      }
    };
    collect(prev);
    collect(incoming);
    const merged: string[] = [];
    for (const id of seen) {
      merged.push(id);
      if (merged.length >= PARTICIPANT_USERIDS_CAP) break;
    }
    return {
      type: 'participant_added',
      count: incoming.count, // latest count is always the most accurate
      userIds: merged,
      // Keep userId as a single legacy field (latest) for old clients
      userId: incoming.userId ?? prev.userId,
    };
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
      this.logger.warn(
        `PubSub message too large (${message.length} bytes) for channel ${channelId}`,
      );
      return;
    }

    const token = this.buildServerToken(channelId);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.FETCH_TIMEOUT_MS);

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
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        this.logger.warn(`PubSub broadcast failed ${res.status} for channel ${channelId}: ${text}`);
      } else {
        this.logger.log(`PubSub broadcast OK to channel ${channelId}: ${message.slice(0, 100)}`);
      }
    } catch (err) {
      this.logger.error(`PubSub broadcast error for channel ${channelId}: ${String(err)}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }
}
