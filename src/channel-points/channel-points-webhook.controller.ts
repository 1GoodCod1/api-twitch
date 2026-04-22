import { Controller, Get, Post, Req, Res, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { SkipThrottle } from '@nestjs/throttler';
import { ChannelPointsEventSubService } from './channel-points-eventsub.service.js';

type WebhookRequest = Request & { rawBody?: Buffer };

@Controller('webhooks/twitch/eventsub')
export class ChannelPointsWebhookController {
  private readonly logger = new Logger(ChannelPointsWebhookController.name);

  constructor(
    private readonly eventSub: ChannelPointsEventSubService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Проверка, что маршрут отвечает (балансировщики). В production без лишних деталей конфигурации.
   * POST от Twitch по-прежнему защищён HMAC (Twitch-Eventsub-Message-Signature + secret подписки).
   */
  @Get()
  @SkipThrottle()
  readiness(@Req() req: Request) {
    const isProd = this.configService.get<boolean>('app.isProd') ?? false;
    if (isProd) {
      return { ok: true };
    }
    const host = req.get('host') ?? 'localhost';
    const proto = req.protocol || 'http';
    const publicPostUrl = `${proto}://${host}/webhooks/twitch/eventsub`;
    return {
      ok: true,
      twitchSendsPostTo: publicPostUrl,
      callbackUrlConfigured: this.eventSub.getCallbackUrl().length > 0,
      secretConfigured: this.eventSub.getWebhookSecret().length >= 10,
      hint:
        'Только для dev: в production этот ответ укорочен. POST webhook проверяется подписью Twitch, без секрета в теле.',
    };
  }

  @Post()
  @SkipThrottle()
  async handle(@Req() req: WebhookRequest, @Res() res: Response): Promise<void> {
    const rawBody = req.rawBody;
    if (!rawBody || !Buffer.isBuffer(rawBody)) {
      this.logger.warn('EventSub webhook: нет rawBody — проверьте middleware для /webhooks/twitch/eventsub');
      res.status(400).send('raw body required');
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const messageType = req.headers['twitch-eventsub-message-type'] as string | undefined;
    const result = await this.eventSub.handleWebhook(
      messageType,
      body,
      rawBody,
      {
        messageId: req.headers['twitch-eventsub-message-id'] as string | undefined,
        messageTimestamp: req.headers['twitch-eventsub-message-timestamp'] as string | undefined,
        messageSignature: req.headers['twitch-eventsub-message-signature'] as string | undefined,
      },
    );

    if (result.status === 200 && messageType === 'webhook_callback_verification') {
      const challenge = typeof result.body === 'string' ? result.body : '';
      res.status(200).type('text/plain').send(challenge);
      return;
    }

    if (typeof result.body === 'string') {
      if (result.body === '') {
        res.status(result.status).end();
      } else {
        res.status(result.status).send(result.body);
      }
      return;
    }

    res.status(result.status).json(result.body);
  }
}
