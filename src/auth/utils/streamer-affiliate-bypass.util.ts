import { ConfigService } from '@nestjs/config';

/**
 * Логины Twitch без статуса Affiliate в API, но с доступом к стримерскому кабинету.
 * Дополняется переменной STREAMER_AFFILIATE_BYPASS_LOGINS (через запятую).
 */
const BUILTIN_STREAMER_AFFILIATE_BYPASS_LOGINS = new Set(['j05k1y']);

export function isStreamerAffiliateBypassLogin(
  configService: ConfigService,
  twitchLogin: string | null | undefined,
): boolean {
  const login = twitchLogin?.trim().toLowerCase();
  if (!login) return false;
  if (BUILTIN_STREAMER_AFFILIATE_BYPASS_LOGINS.has(login)) return true;
  const raw = configService.get<string>('STREAMER_AFFILIATE_BYPASS_LOGINS');
  if (!raw?.trim()) return false;
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .includes(login);
}
