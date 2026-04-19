import { ConfigService } from '@nestjs/config';

export function resolveCorsOrigins(config: ConfigService): string[] {
  const raw = config.get<string>('CORS_ORIGINS');
  if (raw) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const origins = [
    config.get<string>('FRONTEND_URL') ?? ['http://localhost:3001', 'http://localhost:3002'],
    config.get<string>('ADMIN_URL'),
  ];
  return origins.filter((u): u is string => Boolean(u));
}
