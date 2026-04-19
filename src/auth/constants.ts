export const STREAMER_SESSION_COOKIE = 'streamer_session';

/** По умолчанию 7 дней (используется если JWT_EXPIRES_IN не задан или не распарсен) */
export const DEFAULT_SESSION_MAX_AGE_SEC = 7 * 24 * 60 * 60;

/**
 * Парсит JWT_EXPIRES_IN (например "7d", "24h", "1d") в секунды.
 * Единый источник длительности сессии: JWT, cookie maxAge и Redis TTL должны совпадать.
 */
export function parseJwtExpiresToSeconds(expiresIn: string | undefined): number {
  if (!expiresIn || typeof expiresIn !== 'string') return DEFAULT_SESSION_MAX_AGE_SEC;
  const s = expiresIn.trim().toLowerCase();
  const match = s.match(/^(\d+)(d|h|m|s)$/);
  if (!match) return DEFAULT_SESSION_MAX_AGE_SEC;
  const value = parseInt(match[1], 10);
  const unit = match[2];
  if (unit === 'd') return value * 24 * 60 * 60;
  if (unit === 'h') return value * 60 * 60;
  if (unit === 'm') return value * 60;
  return value; // s
}
