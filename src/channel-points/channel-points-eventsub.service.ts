import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { ChannelPointsRedemptionService } from './channel-points-redemption.service.js';
import type { ChannelPointsRedemptionEventV1 } from './channel-points.types.js';

const EVENT_SUB_POINTS_TYPE = 'channel.channel_points_custom_reward_redemption.add';
const EVENT_SUB_STREAM_OFFLINE_TYPE = 'stream.offline';
/** Twitch рекомендует отклонять сообщения старше 10 минут. */
const EVENT_SUB_MAX_AGE_MS = 10 * 60 * 1000;
/** TTL для дедупа messageId — чуть больше окна свежести. */
const EVENT_SUB_DEDUPE_TTL_SEC = 15 * 60;

interface HelixSubRow {
  type?: string;
  condition?: { broadcaster_user_id?: string };
  transport?: { callback?: string };
}

/**
 * EventSub Webhook: подписи Twitch и регистрация подписки на выкупы наград (баллы канала).
 */
@Injectable()
export class ChannelPointsEventSubService {
  private readonly logger = new Logger(ChannelPointsEventSubService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly cryptoService: CryptoService,
    private readonly redemptionService: ChannelPointsRedemptionService,
  ) {}

  getWebhookSecret(): string {
    return (this.configService.get<string>('TWITCH_EVENTSUB_SECRET') ?? '').trim();
  }

  getCallbackUrl(): string {
    return (this.configService.get<string>('TWITCH_EVENTSUB_CALLBACK_URL') ?? '').trim();
  }

  verifySignature(
    messageId: string | undefined,
    messageTimestamp: string | undefined,
    rawBody: Buffer,
    signatureHeader: string | undefined,
  ): boolean {
    const secret = this.getWebhookSecret();
    if (!secret || !messageId || !messageTimestamp || !signatureHeader?.startsWith('sha256=')) {
      return false;
    }
    const ts = Date.parse(messageTimestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > EVENT_SUB_MAX_AGE_MS) {
      this.logger.warn(
        `EventSub: stale or invalid timestamp ${messageTimestamp} (messageId=${messageId})`,
      );
      return false;
    }
    const expectedHex = signatureHeader.slice(7);
    const hmac = createHmac('sha256', secret);
    hmac.update(messageId);
    hmac.update(messageTimestamp);
    hmac.update(rawBody);
    const digest = hmac.digest();
    let expected: Buffer;
    try {
      expected = Buffer.from(expectedHex, 'hex');
    } catch {
      return false;
    }
    if (expected.length !== digest.length) return false;
    return timingSafeEqual(digest, expected);
  }

  async handleWebhook(
    messageType: string | undefined,
    body: Record<string, unknown>,
    rawBody: Buffer,
    headers: {
      messageId?: string;
      messageTimestamp?: string;
      messageSignature?: string;
    },
  ): Promise<{ status: number; body: string | Record<string, unknown> }> {
    if (
      !this.verifySignature(
        headers.messageId,
        headers.messageTimestamp,
        rawBody,
        headers.messageSignature,
      )
    ) {
      return { status: 403, body: 'invalid signature' };
    }

    // Дедуп по messageId — защита от replay валидных (ещё свежих) сообщений.
    if (headers.messageId) {
      const dedupeKey = `eventsub:msg:${headers.messageId}`;
      const ok = await this.redisService
        .getClient()
        .set(dedupeKey, '1', 'EX', EVENT_SUB_DEDUPE_TTL_SEC, 'NX');
      if (ok !== 'OK') {
        this.logger.warn(`EventSub: duplicate messageId ${headers.messageId}`);
        return { status: 200, body: '' };
      }
    }

    if (messageType === 'webhook_callback_verification') {
      const challenge = typeof body.challenge === 'string' ? body.challenge : '';
      return { status: 200, body: challenge };
    }

    if (messageType === 'notification') {
      const sub = body.subscription as { type?: string } | undefined;
      if (sub?.type === EVENT_SUB_POINTS_TYPE) {
        const ev = body.event as ChannelPointsRedemptionEventV1 | undefined;
        if (ev) {
          void this.redemptionService
            .applyRedemption(ev)
            .catch((err: unknown) =>
              this.logger.error(
                `applyRedemption: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
        }
      }

      if (sub?.type === EVENT_SUB_STREAM_OFFLINE_TYPE) {
        const ev = body.event as { broadcaster_user_id?: string } | undefined;
        if (ev?.broadcaster_user_id) {
          void this.redisService
            .publish('stream:offline', ev.broadcaster_user_id)
            .catch((err: unknown) =>
              this.logger.warn(
                `stream.offline publish: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
        }
      }

      return { status: 200, body: '' };
    }

    return { status: 200, body: '' };
  }

  async ensureStreamOfflineSubscription(streamerId: string): Promise<void> {
    const callbackUrl = this.getCallbackUrl();
    const secret = this.getWebhookSecret();
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
    if (!callbackUrl || !secret || secret.length < 10 || !clientId) return;

    const streamer = await this.prisma.streamer.findUnique({ where: { id: streamerId } });
    if (!streamer) return;

    const broadcasterId = streamer.twitchChannelId;
    const dedupeKey = `eventsub:stream_offline:${broadcasterId}`;
    if ((await this.redisService.get(dedupeKey)) === '1') return;

    const accessToken = this.cryptoService.decrypt(streamer.accessToken);
    const listed = await this.fetchAllSubscriptions(accessToken, clientId);
    const exists = listed.some(
      (s) =>
        s.type === EVENT_SUB_STREAM_OFFLINE_TYPE &&
        s.condition?.broadcaster_user_id === broadcasterId &&
        (s.transport as { callback?: string } | undefined)?.callback === callbackUrl,
    );
    if (exists) {
      await this.redisService.set(dedupeKey, '1', 7 * 24 * 60 * 60);
      return;
    }

    const res = await fetch('https://api.twitch.tv/helix/eventsub/subscriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Client-Id': clientId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: EVENT_SUB_STREAM_OFFLINE_TYPE,
        version: '1',
        condition: { broadcaster_user_id: broadcasterId },
        transport: { method: 'webhook', callback: callbackUrl, secret },
      }),
    });

    if (res.ok || res.status === 409) {
      await this.redisService.set(dedupeKey, '1', 7 * 24 * 60 * 60);
      this.logger.log(`EventSub: подписка stream.offline для broadcaster ${broadcasterId}`);
    } else {
      this.logger.warn(`EventSub stream.offline create ${res.status}: ${await res.text()}`);
    }
  }

  async ensurePointsRedemptionSubscription(streamerId: string): Promise<void> {
    const callbackUrl = this.getCallbackUrl();
    const secret = this.getWebhookSecret();
    const clientId = this.configService.get<string>('TWITCH_CLIENT_ID');
    if (!callbackUrl || !secret || secret.length < 10 || !clientId) {
      this.logger.warn(
        'EventSub: задайте TWITCH_EVENTSUB_CALLBACK_URL и TWITCH_EVENTSUB_SECRET (≥10 символов) в .env',
      );
      return;
    }

    const streamer = await this.prisma.streamer.findUnique({ where: { id: streamerId } });
    if (!streamer) return;

    const broadcasterId = streamer.twitchChannelId;
    const dedupeKey = `eventsub:channel_points:${broadcasterId}`;
    const already = await this.redisService.get(dedupeKey);
    if (already === '1') return;

    const accessToken = this.cryptoService.decrypt(streamer.accessToken);

    const listed = await this.fetchAllSubscriptions(accessToken, clientId);
    const exists = listed.some(
      (s) =>
        s.type === EVENT_SUB_POINTS_TYPE &&
        s.condition?.broadcaster_user_id === broadcasterId &&
        (s.transport as { callback?: string } | undefined)?.callback === callbackUrl,
    );
    if (exists) {
      await this.redisService.set(dedupeKey, '1', 7 * 24 * 60 * 60);
      return;
    }

    const created = await this.createPointsSubscription(
      accessToken,
      clientId,
      broadcasterId,
      callbackUrl,
      secret,
    );
    if (created) {
      await this.redisService.set(dedupeKey, '1', 7 * 24 * 60 * 60);
      this.logger.log(
        `EventSub: подписка ${EVENT_SUB_POINTS_TYPE} для broadcaster ${broadcasterId}`,
      );
    }
  }

  private async fetchAllSubscriptions(
    accessToken: string,
    clientId: string,
  ): Promise<HelixSubRow[]> {
    const out: HelixSubRow[] = [];
    let cursor: string | undefined;
    do {
      const url = new URL('https://api.twitch.tv/helix/eventsub/subscriptions');
      url.searchParams.set('first', '100');
      if (cursor) url.searchParams.set('after', cursor);
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Client-Id': clientId,
        },
      });
      if (!res.ok) {
        const t = await res.text();
        this.logger.warn(`EventSub list ${res.status}: ${t}`);
        return out;
      }
      const json = (await res.json()) as { data?: HelixSubRow[]; pagination?: { cursor?: string } };
      out.push(...(json.data ?? []));
      cursor = json.pagination?.cursor;
    } while (cursor);
    return out;
  }

  private async createPointsSubscription(
    accessToken: string,
    clientId: string,
    broadcasterId: string,
    callbackUrl: string,
    secret: string,
  ): Promise<boolean> {
    const res = await fetch('https://api.twitch.tv/helix/eventsub/subscriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Client-Id': clientId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: EVENT_SUB_POINTS_TYPE,
        version: '1',
        condition: { broadcaster_user_id: broadcasterId },
        transport: {
          method: 'webhook',
          callback: callbackUrl,
          secret,
        },
      }),
    });

    if (res.ok || res.status === 409) return true;
    const text = await res.text();
    this.logger.warn(`EventSub create ${res.status}: ${text}`);
    return false;
  }
}
