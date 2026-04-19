import { ConfigService } from '@nestjs/config';

export function resolveCorsOrigins(config: ConfigService): string[] {
  const raw = config.get<string>('CORS_ORIGINS');
  if (raw) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  // Build fallback list as a flat string[] — the previous code had a bug where
  // `?? [array]` would embed an array inside the origins array, breaking CORS.
  const origins: string[] = [];
  const frontendUrl = config.get<string>('FRONTEND_URL');
  if (frontendUrl) {
    origins.push(frontendUrl);
  } else {
    origins.push('http://localhost:3001', 'http://localhost:3002');
  }
  const adminUrl = config.get<string>('ADMIN_URL');
  if (adminUrl) origins.push(adminUrl);
  return origins;
}
