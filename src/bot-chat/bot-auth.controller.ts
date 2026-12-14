import { Controller, Get, Query, Res, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { BotAuthService } from './bot-auth.service.js';
import { BotChatEventSubService } from './bot-chat-eventsub.service.js';

/**
 * Роуты разовой авторизации бот-аккаунта (читателя чата).
 * Инициализация защищена BOT_SETUP_SECRET (если задан) — чтобы посторонний
 * не перепривязал бот-слот на свой аккаунт.
 */
@Controller('auth/bot/twitch')
export class BotAuthController {
  constructor(
    private readonly botAuth: BotAuthService,
    private readonly config: ConfigService,
    private readonly botChat: BotChatEventSubService,
  ) {}

  @Get()
  async start(@Query('secret') secret: string | undefined, @Res() res: Response): Promise<void> {
    const required = (this.config.get<string>('BOT_SETUP_SECRET') ?? '').trim();
    if (required && secret !== required) {
      throw new ForbiddenException('Invalid setup secret');
    }
    const url = await this.botAuth.buildAuthorizeUrl();
    res.redirect(url);
  }

  @Get('status')
  async status(@Query('secret') secret: string | undefined) {
    const required = (this.config.get<string>('BOT_SETUP_SECRET') ?? '').trim();
    if (required && secret !== required) {
      throw new ForbiddenException('Invalid setup secret');
    }
    const cred = await this.botAuth.getCredential();
    const live = this.botChat.getStatus();
    return {
      configured: this.botAuth.isConfigured(),
      bound: !!cred,
      login: cred?.twitchUsername ?? null,
      botUserId: cred?.twitchUserId ?? null,
      scopes: cred?.scopes ?? null,
      active: live.active,
      subscribedChannels: live.subscribedChannels,
    };
  }

  @Get('callback')
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    if (error) {
      res
        .status(400)
        .type('html')
        .send(this.page(`Авторизация отклонена: ${error}`, false));
      return;
    }
    try {
      const { login } = await this.botAuth.handleCallback(code ?? '', state ?? '');
      // Поднимаем EventSub-listener сразу, без рестарта приложения.
      await this.botChat.reload().catch(() => undefined);
      res
        .type('html')
        .send(this.page(`Бот-читатель привязан: <b>${login}</b>. Можно закрыть вкладку.`, true));
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Ошибка авторизации';
      res.status(400).type('html').send(this.page(msg, false));
    }
  }

  private page(message: string, ok: boolean): string {
    const color = ok ? '#34d399' : '#f87171';
    return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>1MP Studio Bot</title></head>
<body style="margin:0;background:#0a0b10;color:#e4e4e7;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh">
<div style="text-align:center;padding:2rem;border:1px solid rgba(255,255,255,.08);border-radius:16px;background:#16171d;max-width:420px">
<div style="font-size:2.5rem;margin-bottom:1rem">${ok ? '✓' : '✕'}</div>
<div style="color:${color};font-size:1.05rem;line-height:1.5">${message}</div>
</div></body></html>`;
  }
}
