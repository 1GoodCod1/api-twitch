function parsePort(value: string | undefined, fallback: number): number {
  const n = parseInt(value ?? String(fallback), 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === '') {
    return defaultValue;
  }
  return value !== 'false' && value !== '0';
}

/**
 * Единая фабрика конфигурации: вложенные ключи (`app.isProd`, `redis.host`, …)
 * и плоские дубликаты env-имён для существующих `config.get('JWT_SECRET')` и т.п.
 */
export default () => {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const isProd = nodeEnv === 'production';
  const isDev = nodeEnv === 'development';
  const isTest = nodeEnv === 'test';

  const port = parsePort(process.env.PORT, 3000);
  const redisPort = parsePort(process.env.REDIS_PORT, 6379);
  const useBitmapRegistration = parseBool(process.env.USE_BITMAP_REGISTRATION, true);

  return {
    app: {
      nodeEnv,
      isProd,
      isDev,
      isTest,
      port,
    },
    jwt: {
      secret: process.env.JWT_SECRET,
      expiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
    },
    session: {
      secret: process.env.SESSION_SECRET,
      fingerprintValidation: process.env.SESSION_FINGERPRINT_VALIDATION ?? 'true',
    },
    twitch: {
      clientId: process.env.TWITCH_CLIENT_ID,
      clientSecret: process.env.TWITCH_CLIENT_SECRET,
      redirectUri: process.env.TWITCH_REDIRECT_URI,
      apiBaseUrl: process.env.TWITCH_API_BASE_URL ?? 'https://api.twitch.tv/helix',
      eventsubCallbackUrl: process.env.TWITCH_EVENTSUB_CALLBACK_URL,
      eventsubSecret: process.env.TWITCH_EVENTSUB_SECRET,
      extSecret: process.env.TWITCH_EXT_SECRET,
      extClientId: process.env.TWITCH_EXT_CLIENT_ID,
      extRedirectUri: process.env.TWITCH_EXT_REDIRECT_URI,
    },
    redis: {
      host: process.env.REDIS_HOST ?? 'localhost',
      port: redisPort,
      password: process.env.REDIS_PASSWORD || undefined,
    },
    admin: {
      twitchIds: process.env.ADMIN_TWITCH_IDS ?? '',
      email: process.env.ADMIN_EMAIL,
      password: process.env.ADMIN_PASSWORD,
      sessionSecret: process.env.ADMIN_SESSION_SECRET,
    },
    urls: {
      frontend: process.env.FRONTEND_URL ?? 'http://localhost:3001',
    },
    features: {
      useBitmapRegistration,
    },

    NODE_ENV: nodeEnv,
    PORT: port,
    JWT_SECRET: process.env.JWT_SECRET,
    JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN ?? '7d',
    TOKEN_ENCRYPTION_KEY: process.env.TOKEN_ENCRYPTION_KEY,
    TWITCH_CLIENT_ID: process.env.TWITCH_CLIENT_ID,
    TWITCH_CLIENT_SECRET: process.env.TWITCH_CLIENT_SECRET,
    TWITCH_REDIRECT_URI: process.env.TWITCH_REDIRECT_URI,
    TWITCH_EVENTSUB_CALLBACK_URL: process.env.TWITCH_EVENTSUB_CALLBACK_URL,
    TWITCH_EVENTSUB_SECRET: process.env.TWITCH_EVENTSUB_SECRET,
    TWITCH_API_BASE_URL: process.env.TWITCH_API_BASE_URL ?? 'https://api.twitch.tv/helix',
    TWITCH_EXT_SECRET: process.env.TWITCH_EXT_SECRET,
    TWITCH_EXT_CLIENT_ID: process.env.TWITCH_EXT_CLIENT_ID,
    TWITCH_EXT_REDIRECT_URI: process.env.TWITCH_EXT_REDIRECT_URI,
    REDIS_HOST: process.env.REDIS_HOST ?? 'localhost',
    REDIS_PORT: redisPort,
    REDIS_PASSWORD: process.env.REDIS_PASSWORD || undefined,
    FRONTEND_URL: process.env.FRONTEND_URL ?? 'http://localhost:3001',
    SESSION_SECRET: process.env.SESSION_SECRET,
    ADMIN_TWITCH_IDS: process.env.ADMIN_TWITCH_IDS ?? '',
    STREAMER_AFFILIATE_BYPASS_LOGINS: process.env.STREAMER_AFFILIATE_BYPASS_LOGINS ?? '',
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_SESSION_SECRET: process.env.ADMIN_SESSION_SECRET,
    SESSION_FINGERPRINT_VALIDATION: process.env.SESSION_FINGERPRINT_VALIDATION ?? 'true',
    USE_BITMAP_REGISTRATION: useBitmapRegistration,
    DATABASE_URL: process.env.DATABASE_URL,
  };
};
