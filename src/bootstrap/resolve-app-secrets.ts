import { ConfigService } from '@nestjs/config';
import {
  DEV_SESSION_SECRET_FALLBACK,
  MIN_SECRET_LENGTH,
} from './bootstrap.constants.js';
import { bootstrapLogger } from './bootstrap.logger.js';

export function resolveAppSecrets(
  config: ConfigService,
  isProd: boolean,
): { sessionSecret: string } {
  const sessionSecret = config.get<string>('SESSION_SECRET') || config.get<string>('JWT_SECRET');
  const jwtSecret = config.get<string>('JWT_SECRET');

  if (isProd) {
    if (!sessionSecret || sessionSecret.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `SESSION_SECRET must be set and at least ${MIN_SECRET_LENGTH} characters in production`,
      );
    }
    if (!jwtSecret || jwtSecret.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `JWT_SECRET must be set and at least ${MIN_SECRET_LENGTH} characters in production`,
      );
    }
  } else if (!jwtSecret) {
    bootstrapLogger.warn('JWT_SECRET is not set — set it before going to production');
  }

  return { sessionSecret: sessionSecret ?? DEV_SESSION_SECRET_FALLBACK };
}
