import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { RefreshingAuthProvider, type AccessToken } from '@twurple/auth';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';

/** Scope, достаточный для чтения чата через EventSub channel.chat.message. */
const BOT_SCOPES = ['user:read:chat'];
const STATE_TTL_SEC = 600;

interface TwitchTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string[];
  token_type: string;
}

interface TwitchValidateResponse {
  user_id: string;
  login: string;
  scopes: string[];
}

/**
 * OAuth бот-аккаунта (читателя чата): обмен кода, шифрованное хранение токена
 * в BotCredential и фабрика RefreshingAuthProvider с авто-сохранением рефреша.
 * Только чтение публичного чата (scope user:read:chat) — ничего не пишет.
 */
@Injectable()
export class BotAuthService {
  private readonly logger = new Logger(BotAuthService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly crypto: CryptoService,
  ) {}

  private clientId(): string {
    return this.config.get<string>('TWITCH_CLIENT_ID') ?? '';
  }
  private clientSecret(): string {
    return this.config.get<string>('TWITCH_CLIENT_SECRET') ?? '';
  }
  private redirectUri(): string {
    return (this.config.get<string>('TWITCH_BOT_REDIRECT_URI') ?? '').trim();
  }

  isConfigured(): boolean {
    return !!this.clientId() && !!this.clientSecret() && !!this.redirectUri();
  }

  /** URL авторизации Twitch. state кладём в Redis для проверки на callback (CSRF). */
  async buildAuthorizeUrl(): Promise<string> {
    if (!this.isConfigured()) {
      throw new BadRequestException(
        'Бот не настроен: задайте TWITCH_CLIENT_ID/SECRET и TWITCH_BOT_REDIRECT_URI в .env',
      );
    }
    const state = crypto.randomBytes(16).toString('hex');
    await this.redis.set(`bot:oauth:state:${state}`, '1', STATE_TTL_SEC);

    const url = new URL('https://id.twitch.tv/oauth2/authorize');
    url.searchParams.set('client_id', this.clientId());
    url.searchParams.set('redirect_uri', this.redirectUri());
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', BOT_SCOPES.join(' '));
    url.searchParams.set('force_verify', 'true');
    url.searchParams.set('state', state);
    return url.toString();
  }

  /** Обмен кода на токены, валидация (user_id/login) и сохранение единственной записи. */
  async handleCallback(code: string, state: string): Promise<{ login: string }> {
    if (!code || !state) throw new BadRequestException('Missing code/state');
    const stateKey = `bot:oauth:state:${state}`;
    if ((await this.redis.get(stateKey)) !== '1') {
      throw new BadRequestException('Invalid or expired state');
    }
    await this.redis.del(stateKey);

    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId(),
        client_secret: this.clientSecret(),
        code,
        grant_type: 'authorization_code',
        redirect_uri: this.redirectUri(),
      }),
    });
    if (!tokenRes.ok) {
      throw new BadRequestException(`Token exchange failed: ${tokenRes.status} ${await tokenRes.text()}`);
    }
    const token = (await tokenRes.json()) as TwitchTokenResponse;

    const validateRes = await fetch('https://id.twitch.tv/oauth2/validate', {
      headers: { Authorization: `OAuth ${token.access_token}` },
    });
    if (!validateRes.ok) {
      throw new BadRequestException(`Token validate failed: ${validateRes.status}`);
    }
    const info = (await validateRes.json()) as TwitchValidateResponse;

    // Единственная запись: чистим старые, пишем новую (можно перепривязать другой аккаунт).
    await this.prisma.botCredential.deleteMany({});
    await this.prisma.botCredential.create({
      data: {
        twitchUserId: info.user_id,
        twitchUsername: info.login,
        accessToken: this.crypto.encrypt(token.access_token),
        refreshToken: this.crypto.encrypt(token.refresh_token),
        scopes: (token.scope ?? info.scopes ?? []).join(' '),
        expiresIn: token.expires_in ?? null,
        obtainedAt: new Date(),
      },
    });

    this.logger.log(`Bot chat reader authorized: ${info.login} (${info.user_id})`);
    return { login: info.login };
  }

  /** Текущая бот-учётка (или null, если не авторизована). */
  async getCredential() {
    return this.prisma.botCredential.findFirst();
  }

  /**
   * RefreshingAuthProvider с зарегистрированным бот-пользователем.
   * onRefresh сохраняет обновлённый токен обратно в БД. Возвращает null, если бот не авторизован.
   */
  async buildAuthProvider(): Promise<{ authProvider: RefreshingAuthProvider; userId: string } | null> {
    if (!this.isConfigured()) return null;
    const cred = await this.getCredential();
    if (!cred) return null;

    const authProvider = new RefreshingAuthProvider({
      clientId: this.clientId(),
      clientSecret: this.clientSecret(),
    });

    authProvider.onRefresh((userId, newToken) => {
      void this.persistRefreshedToken(userId, newToken).catch((err: unknown) =>
        this.logger.warn(`bot token persist failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    });

    const initialToken: AccessToken = {
      accessToken: this.crypto.decrypt(cred.accessToken),
      refreshToken: this.crypto.decrypt(cred.refreshToken),
      scope: cred.scopes ? cred.scopes.split(' ').filter(Boolean) : BOT_SCOPES,
      expiresIn: cred.expiresIn ?? 0,
      obtainmentTimestamp: cred.obtainedAt.getTime(),
    };

    const userId = await authProvider.addUserForToken(initialToken, ['chat']);
    return { authProvider, userId };
  }

  private async persistRefreshedToken(userId: string, token: AccessToken): Promise<void> {
    await this.prisma.botCredential.updateMany({
      where: { twitchUserId: userId },
      data: {
        accessToken: this.crypto.encrypt(token.accessToken),
        ...(token.refreshToken ? { refreshToken: this.crypto.encrypt(token.refreshToken) } : {}),
        scopes: (token.scope ?? []).join(' '),
        expiresIn: token.expiresIn ?? null,
        obtainedAt: new Date(token.obtainmentTimestamp),
      },
    });
  }
}
