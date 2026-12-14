import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { steamId64FromPartner } from '../common/steam-trade-url.js';

/** level: null — профиль скрыт, уровень Steam не отдаёт */
export type SteamLevel = { level: number | null };

const CACHE_OK_SEC = 6 * 3600;
const CACHE_PRIVATE_SEC = 120;

/**
 * Уровень Steam по ссылке на обмен (Steam Web API, ключ STEAM_API_KEY).
 * Ответы кэшируются в Redis, чтобы наплыв зрителей не упирался в лимиты Steam.
 */
@Injectable()
export class SteamLevelService {
  private readonly logger = new Logger(SteamLevelService.name);
  private readonly inflight = new Map<string, Promise<SteamLevel>>();

  constructor(private readonly redis: RedisService) {}

  get available(): boolean {
    return !!process.env.STEAM_API_KEY?.trim();
  }

  async getLevel(partner: string): Promise<SteamLevel> {
    const key = `steam:lvl:${partner}`;
    const cached = await this.redis.getClient().get(key);
    if (cached !== null) return { level: cached === 'private' ? null : Number(cached) };

    const running = this.inflight.get(partner);
    if (running) return running;
    const job = this.fetchLevel(partner)
      .then(async (res) => {
        await this.redis
          .getClient()
          .set(
            key,
            res.level === null ? 'private' : String(res.level),
            'EX',
            res.level === null ? CACHE_PRIVATE_SEC : CACHE_OK_SEC,
          );
        return res;
      })
      .finally(() => this.inflight.delete(partner));
    this.inflight.set(partner, job);
    return job;
  }

  private async fetchLevel(partner: string): Promise<SteamLevel> {
    const apiKey = process.env.STEAM_API_KEY?.trim();
    if (!apiKey) throw new ServiceUnavailableException('Проверка уровня Steam не настроена');
    const url =
      `https://api.steampowered.com/IPlayerService/GetSteamLevel/v1/` +
      `?key=${encodeURIComponent(apiKey)}&steamid=${steamId64FromPartner(partner)}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { response?: { player_level?: number } };
      const lvl = body.response?.player_level;
      return { level: typeof lvl === 'number' ? lvl : null };
    } catch (err) {
      this.logger.warn(`Steam level: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Steam не отвечает — попробуйте через минуту');
    }
  }
}
