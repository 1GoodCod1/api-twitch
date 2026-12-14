import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';

/**
 * Каталог скинов CS2 для аирдропа. Источник — открытая база ByMykel/CSGO-API (~2200 скинов
 * с категориями, оружием, редкостью и картинками Steam). Скачиваем один раз, ужимаем до нужных
 * полей и держим в памяти + Redis на сутки. Если одно зеркало упало — пробуем следующее.
 */

const SOURCES = [
  'https://raw.githubusercontent.com/ByMykel/CSGO-API/main/public/api/en/skins.json',
  'https://cdn.jsdelivr.net/gh/ByMykel/CSGO-API@main/public/api/en/skins.json',
];
const REDIS_KEY = 'airdrop:skins:v2';
const TTL_SEC = 24 * 60 * 60;
const RETRY_MS = 5 * 60_000;

export const SKIN_CATEGORIES = ['knives', 'gloves', 'rifles', 'pistols', 'smgs', 'heavy'] as const;
export type SkinCategory = (typeof SKIN_CATEGORIES)[number] | 'equipment';

export const SKIN_RARITIES = [
  'consumer',
  'industrial',
  'milspec',
  'restricted',
  'classified',
  'covert',
  'gold',
] as const;
export type SkinRarity = (typeof SKIN_RARITIES)[number];

export const RARITY_META: Record<SkinRarity, { color: string; label: string; autoWeight: number }> =
  {
    consumer: { color: '#B0C3D9', label: 'Ширпотреб', autoWeight: 120 },
    industrial: { color: '#5E98D9', label: 'Промышленное', autoWeight: 95 },
    milspec: { color: '#4B69FF', label: 'Армейское', autoWeight: 70 },
    restricted: { color: '#8847FF', label: 'Запрещённое', autoWeight: 32 },
    classified: { color: '#D32CE6', label: 'Засекреченное', autoWeight: 14 },
    covert: { color: '#EB4B4B', label: 'Тайное', autoWeight: 5 },
    gold: { color: '#E4AE39', label: '★ Нож / перчатки', autoWeight: 1.5 },
  };

export type CatalogSkin = {
  id: string;
  name: string;
  weapon: string;
  skinName: string;
  category: SkinCategory;
  rarity: SkinRarity;
  rarityColor: string;
  rarityLabel: string;
  image: string;
  stattrak: boolean;
};

type RawSkin = {
  id?: string;
  name?: string;
  weapon?: { name?: string };
  category?: { id?: string };
  pattern?: { name?: string };
  rarity?: { id?: string };
  image?: string;
  stattrak?: boolean;
  /** Фаза Доплера/Гамма-Доплера: Ruby, Sapphire, Phase 1… — иначе названия совпадают */
  phase?: string;
};

function mapCategory(id = ''): SkinCategory {
  if (id.includes('melee')) return 'knives';
  if (id.includes('gloves')) return 'gloves';
  if (id.includes('rifles')) return 'rifles';
  if (id.includes('pistols')) return 'pistols';
  if (id.includes('smgs')) return 'smgs';
  if (id.includes('heavy')) return 'heavy';
  return 'equipment';
}

function mapRarity(id = '', category: SkinCategory): SkinRarity {
  if (category === 'knives' || category === 'gloves') return 'gold';
  if (id.includes('contraband')) return 'gold';
  if (id.includes('ancient')) return 'covert';
  if (id.includes('legendary')) return 'classified';
  if (id.includes('mythical')) return 'restricted';
  if (id.includes('uncommon')) return 'industrial';
  if (id.includes('rare')) return 'milspec';
  if (id.includes('common')) return 'consumer';
  return 'milspec';
}

export type SkinQuery = {
  q?: string;
  category?: SkinCategory | null;
  weapon?: string | null;
  rarity?: SkinRarity | null;
  offset: number;
  limit: number;
};

@Injectable()
export class AirdropCatalogService {
  private readonly logger = new Logger(AirdropCatalogService.name);
  private skins: CatalogSkin[] | null = null;
  private byId = new Map<string, CatalogSkin>();
  private loading: Promise<CatalogSkin[]> | null = null;
  private failedAt = 0;

  constructor(private readonly redis: RedisService) {}

  /** Каталог (пустой массив, если источник сейчас недоступен) */
  async all(): Promise<CatalogSkin[]> {
    if (this.skins) return this.skins;
    if (this.loading) return this.loading;
    if (Date.now() - this.failedAt < RETRY_MS) return [];
    this.loading = this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  async get(id: string): Promise<CatalogSkin | undefined> {
    await this.all();
    return this.byId.get(id);
  }

  async findByName(name: string): Promise<CatalogSkin | undefined> {
    const list = await this.all();
    return list.find((s) => s.name === name) ?? list.find((s) => s.name.startsWith(`${name} (`));
  }

  async search(query: SkinQuery) {
    const list = await this.all();
    // Каждое слово ищем отдельно: «ak redline» найдёт «AK-47 | Redline»
    const words = (query.q ?? '')
      .toLowerCase()
      .replace(/[|()★]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    const filtered = list.filter(
      (s) =>
        (!query.category || s.category === query.category) &&
        (!query.weapon || s.weapon === query.weapon) &&
        (!query.rarity || s.rarity === query.rarity) &&
        (words.length === 0 || words.every((w) => s.name.toLowerCase().includes(w))),
    );
    return {
      total: filtered.length,
      items: filtered.slice(query.offset, query.offset + query.limit),
      ready: list.length > 0,
    };
  }

  /** Для фильтров: категории и редкости со счётчиками, оружие по категориям */
  async facets() {
    const list = await this.all();
    const categories: Record<string, number> = {};
    const rarities: Record<string, number> = {};
    const weapons: Record<string, Set<string>> = {};
    for (const s of list) {
      categories[s.category] = (categories[s.category] ?? 0) + 1;
      rarities[s.rarity] = (rarities[s.rarity] ?? 0) + 1;
      (weapons[s.category] ??= new Set()).add(s.weapon);
    }
    return {
      total: list.length,
      categories,
      rarities,
      weapons: Object.fromEntries(Object.entries(weapons).map(([k, v]) => [k, [...v].sort()])),
      rarityMeta: RARITY_META,
    };
  }

  private async load(): Promise<CatalogSkin[]> {
    const cached = await this.redis.get(REDIS_KEY).catch(() => null);
    if (cached) {
      try {
        return this.remember(JSON.parse(cached) as CatalogSkin[]);
      } catch {
        /* битый кэш — скачаем заново */
      }
    }
    for (const url of SOURCES) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) continue;
        const rows = (await res.json()) as RawSkin[];
        const skins: CatalogSkin[] = [];
        for (const r of rows) {
          if (!r?.id || !r.name || !r.image) continue;
          const category = mapCategory(r.category?.id);
          if (category === 'equipment') continue;
          const rarity = mapRarity(r.rarity?.id, category);
          const parts = r.name.split('|').map((p) => p.trim());
          const phase = r.phase ? ` (${r.phase})` : '';
          skins.push({
            id: r.id,
            name: `${r.name}${phase}`,
            weapon: (r.weapon?.name || parts[0] || 'CS2').replace(/^★\s*/, ''),
            skinName: `${r.pattern?.name || parts[1] || 'Vanilla'}${phase}`,
            category,
            rarity,
            rarityColor: RARITY_META[rarity].color,
            rarityLabel: RARITY_META[rarity].label,
            image: r.image,
            stattrak: !!r.stattrak,
          });
        }
        if (skins.length > 100) {
          await this.redis.set(REDIS_KEY, JSON.stringify(skins), TTL_SEC).catch(() => undefined);
          this.logger.log(`CS2 skins catalog loaded: ${skins.length}`);
          return this.remember(skins);
        }
      } catch (e) {
        this.logger.warn(`CS2 skins source failed: ${url} (${(e as Error).message})`);
      }
    }
    this.failedAt = Date.now();
    return [];
  }

  private remember(skins: CatalogSkin[]): CatalogSkin[] {
    this.skins = skins;
    this.byId = new Map(skins.map((s) => [s.id, s]));
    return skins;
  }
}
