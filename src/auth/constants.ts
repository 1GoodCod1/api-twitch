export const STREAMER_SESSION_COOKIE = 'streamer_session';
export const STREAMER_REFRESH_COOKIE = 'streamer_refresh';
export const VIEWER_SESSION_COOKIE = 'viewer_session';
/** Viewer session TTL по умолчанию — 7 дней. */
export const DEFAULT_VIEWER_SESSION_MAX_AGE_SEC = 7 * 24 * 60 * 60;

/** Access token TTL по умолчанию — 15 минут. */
export const DEFAULT_ACCESS_TOKEN_MAX_AGE_SEC = 15 * 60;
/** Refresh token TTL по умолчанию — 7 дней. Сессия живёт столько же. */
export const DEFAULT_REFRESH_TOKEN_MAX_AGE_SEC = 7 * 24 * 60 * 60;
/** @deprecated используйте DEFAULT_REFRESH_TOKEN_MAX_AGE_SEC */
export const DEFAULT_SESSION_MAX_AGE_SEC = DEFAULT_REFRESH_TOKEN_MAX_AGE_SEC;

function parseDuration(value: string | undefined, fallback: number): number {
  if (!value || typeof value !== 'string') return fallback;
  const s = value.trim().toLowerCase();
  const match = s.match(/^(\d+)(d|h|m|s)$/);
  if (!match) return fallback;
  const n = parseInt(match[1], 10);
  const unit = match[2];
  if (unit === 'd') return n * 24 * 60 * 60;
  if (unit === 'h') return n * 60 * 60;
  if (unit === 'm') return n * 60;
  return n;
}

/** Парсит AT_EXPIRES_IN (например "15m", "1h") в секунды. */
export function parseAccessTokenExpiry(expiresIn: string | undefined): number {
  return parseDuration(expiresIn, DEFAULT_ACCESS_TOKEN_MAX_AGE_SEC);
}

/** Парсит RT_EXPIRES_IN (например "7d", "30d") в секунды. */
export function parseRefreshTokenExpiry(expiresIn: string | undefined): number {
  return parseDuration(expiresIn, DEFAULT_REFRESH_TOKEN_MAX_AGE_SEC);
}

/** @deprecated используйте parseRefreshTokenExpiry */
export function parseJwtExpiresToSeconds(expiresIn: string | undefined): number {
  return parseRefreshTokenExpiry(expiresIn);
}
