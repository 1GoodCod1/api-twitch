export const BODY_SIZE_LIMIT = '1mb';
export const SESSION_COOKIE_NAME = 'twitch.sid';
export const SESSION_COOKIE_MAX_AGE_MS = 10 * 60 * 1000;
export const MIN_SECRET_LENGTH = 32;
export const DEV_SESSION_SECRET_FALLBACK = 'dev-session-secret-min-32-characters';
/** AES-256 key: utf8 "dev-token-encryption-key-32bytes" as base64. Dev-only. */
export const DEV_TOKEN_ENCRYPTION_KEY_FALLBACK =
  'ZGV2LXRva2VuLWVuY3J5cHRpb24ta2V5LTMyYnl0ZXM=';
export const SHUTDOWN_TIMEOUT_MS = 15_000;
