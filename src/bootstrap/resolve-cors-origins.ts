import { ConfigService } from '@nestjs/config';

// Twitch extension iframes are served from these origins and must be allowed.
const TWITCH_EXTENSION_ORIGINS = [
  'https://supervisor.ext-twitch.tv',
  'https://extension-files.twitch.tv',
];

// Matches any *.ext-twitch.tv subdomain (channel pages, developer rig, etc.)
const EXT_TWITCH_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.ext-twitch\.tv$/;

export function resolveCorsOrigins(
  config: ConfigService,
): (string | RegExp)[] {
  const raw = config.get<string>('CORS_ORIGINS');
  const base: (string | RegExp)[] = raw
    ? raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : (() => {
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
      })();

  return [...base, ...TWITCH_EXTENSION_ORIGINS, EXT_TWITCH_ORIGIN_RE];
}
