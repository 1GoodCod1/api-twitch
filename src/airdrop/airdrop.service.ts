import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomInt, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { AirdropCatalogService, RARITY_META, type CatalogSkin } from './airdrop-catalog.service.js';

/**
 * Аирдроп стримера: три кейса со скинами CS2, шансы (авто по редкости или ручные),
 * открытие с броском на сервере и история дропов. Всё хранится в базе.
 */

export const SLOTS = [1, 2, 3] as const;
const MAX_ITEMS = 100;
const HISTORY_LIMIT = 30;

const PALETTES: Record<string, string> = { emerald: '#22C55E', violet: '#A855F7', gold: '#F59E0B' };

const DEFAULTS: { slot: number; name: string; paletteId: string; skins: string[] }[] = [
  {
    slot: 1,
    name: 'Спецгруз',
    paletteId: 'emerald',
    skins: [
      'AK-47 | Slate',
      'AWP | Atheris',
      'AK-47 | Redline',
      'USP-S | Cortex',
      'AK-47 | Ice Coaled',
      'AWP | Asiimov',
      '★ Bayonet | Gamma Doppler',
    ],
  },
  {
    slot: 2,
    name: 'Фантом',
    paletteId: 'violet',
    skins: [
      'Desert Eagle | Blaze',
      'Glock-18 | Fade',
      'M4A1-S | Decimator',
      'M4A1-S | Blue Phosphor',
      'USP-S | Kill Confirmed',
      'M4A1-S | Printstream',
      '★ Karambit | Doppler',
    ],
  },
  {
    slot: 3,
    name: 'Голд-Дроп',
    paletteId: 'gold',
    skins: [
      'AK-47 | Vulcan',
      'Desert Eagle | Printstream',
      'AK-47 | Fire Serpent',
      'AWP | Fade',
      'AWP | Dragon Lore',
      '★ M9 Bayonet | Lore',
      '★ Butterfly Knife | Fade',
    ],
  },
];

export type CrateItem = {
  uid: string;
  skinId: string;
  name: string;
  weapon: string;
  skinName: string;
  category: string;
  rarity: string;
  rarityColor: string;
  rarityLabel: string;
  image: string;
  manualChance: number;
};

export type CrateView = {
  slot: number;
  name: string;
  paletteId: string;
  autoChances: boolean;
  items: CrateItem[];
};

/** Что клиент может прислать про предмет: только ссылку на скин и ручной шанс */
type ItemInput = { uid?: unknown; skinId?: unknown; manualChance?: unknown };

function clampChance(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n * 100) / 100)) : 0;
}

function itemFromSkin(skin: CatalogSkin, manualChance: number, uid?: string): CrateItem {
  return {
    uid: uid && /^[\w-]{4,64}$/.test(uid) ? uid : randomUUID(),
    skinId: skin.id,
    name: skin.name,
    weapon: skin.weapon,
    skinName: skin.skinName,
    category: skin.category,
    rarity: skin.rarity,
    rarityColor: skin.rarityColor,
    rarityLabel: skin.rarityLabel,
    image: skin.image,
    manualChance,
  };
}

function readItems(json: Prisma.JsonValue): CrateItem[] {
  return Array.isArray(json) ? (json as unknown as CrateItem[]) : [];
}

/** Итоговые шансы в %: авто — по весу редкости, ручные — нормализованные до 100 */
export function effectiveChances(crate: { autoChances: boolean; items: CrateItem[] }): number[] {
  const items = crate.items;
  if (items.length === 0) return [];
  const weights = crate.autoChances
    ? items.map((it) => RARITY_META[it.rarity as keyof typeof RARITY_META]?.autoWeight ?? 20)
    : items.map((it) => Math.max(0, Number(it.manualChance) || 0));
  const total = weights.reduce((a, b) => a + b, 0);
  if (total <= 0) return items.map(() => Number((100 / items.length).toFixed(2)));
  return weights.map((w) => Number(((w / total) * 100).toFixed(2)));
}

@Injectable()
export class AirdropService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: AirdropCatalogService,
  ) {}

  private toView(row: {
    slot: number;
    name: string;
    paletteId: string;
    autoChances: boolean;
    items: Prisma.JsonValue;
  }): CrateView {
    return {
      slot: row.slot,
      name: row.name,
      paletteId: row.paletteId,
      autoChances: row.autoChances,
      items: readItems(row.items),
    };
  }

  private async defaultItems(slot: number): Promise<CrateItem[]> {
    const def = DEFAULTS.find((d) => d.slot === slot);
    if (!def) return [];
    const out: CrateItem[] = [];
    for (const name of def.skins) {
      const skin = await this.catalog.findByName(name);
      if (skin) out.push(itemFromSkin(skin, 0));
    }
    return out;
  }

  /** Три кейса стримера; при первом заходе создаём стандартные */
  async crates(streamerId: string): Promise<CrateView[]> {
    const rows = await this.prisma.airdropCrate.findMany({
      where: { streamerId },
      orderBy: { slot: 'asc' },
    });
    const have = new Set(rows.map((r) => r.slot));
    for (const def of DEFAULTS) {
      if (have.has(def.slot)) continue;
      const items = await this.defaultItems(def.slot);
      const created = await this.prisma.airdropCrate.upsert({
        where: { streamerId_slot: { streamerId, slot: def.slot } },
        create: {
          streamerId,
          slot: def.slot,
          name: def.name,
          paletteId: def.paletteId,
          items: items as unknown as Prisma.InputJsonValue,
        },
        update: {},
      });
      rows.push(created);
    }
    // Старые кейсы, созданные пока каталог был недоступен, — дозаполняем
    for (const row of rows) {
      if (
        readItems(row.items).length === 0 &&
        row.updatedAt.getTime() === row.createdAt.getTime()
      ) {
        const items = await this.defaultItems(row.slot);
        if (items.length) {
          const fixed = await this.prisma.airdropCrate.update({
            where: { id: row.id },
            data: { items: items as unknown as Prisma.InputJsonValue },
          });
          Object.assign(row, fixed);
        }
      }
    }
    return rows.sort((a, b) => a.slot - b.slot).map((r) => this.toView(r));
  }

  /** Сохранить кейс. Предметы клиент передаёт ссылками на каталог — картинки и названия берём сами */
  async update(
    streamerId: string,
    slot: number,
    patch: { name?: unknown; autoChances?: unknown; items?: unknown },
  ): Promise<CrateView> {
    const row = await this.prisma.airdropCrate.findUnique({
      where: { streamerId_slot: { streamerId, slot } },
    });
    if (!row) throw new NotFoundException('Кейс не найден');
    const data: Prisma.AirdropCrateUpdateInput = {};

    if (patch.name !== undefined) {
      const name = String(patch.name ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 28);
      if (!name) throw new BadRequestException('Пустое название');
      data.name = name;
    }
    if (patch.autoChances !== undefined) data.autoChances = patch.autoChances === true;

    if (patch.items !== undefined) {
      if (!Array.isArray(patch.items) || patch.items.length > MAX_ITEMS)
        throw new BadRequestException('Неверный список скинов');
      const current = new Map(readItems(row.items).map((it) => [it.uid, it]));
      const next: CrateItem[] = [];
      for (const raw of patch.items as ItemInput[]) {
        const skinId = typeof raw?.skinId === 'string' ? raw.skinId : '';
        const uid = typeof raw?.uid === 'string' ? raw.uid : undefined;
        const chance = clampChance(raw?.manualChance);
        const skin = skinId ? await this.catalog.get(skinId) : undefined;
        if (skin) {
          next.push(itemFromSkin(skin, chance, uid));
          continue;
        }
        // Каталог временно недоступен — оставляем уже сохранённый предмет
        const kept = uid ? current.get(uid) : undefined;
        if (kept && kept.skinId === skinId) next.push({ ...kept, manualChance: chance });
        else throw new BadRequestException('Неизвестный скин');
      }
      data.items = next as unknown as Prisma.InputJsonValue;
    }

    const saved = await this.prisma.airdropCrate.update({ where: { id: row.id }, data });
    return this.toView(saved);
  }

  async reset(streamerId: string, slot: number): Promise<CrateView> {
    const def = DEFAULTS.find((d) => d.slot === slot);
    if (!def) throw new NotFoundException('Кейс не найден');
    const items = await this.defaultItems(slot);
    const saved = await this.prisma.airdropCrate.upsert({
      where: { streamerId_slot: { streamerId, slot } },
      create: {
        streamerId,
        slot,
        name: def.name,
        paletteId: def.paletteId,
        items: items as unknown as Prisma.InputJsonValue,
      },
      update: {
        name: def.name,
        paletteId: def.paletteId,
        autoChances: true,
        items: items as unknown as Prisma.InputJsonValue,
      },
    });
    return this.toView(saved);
  }

  /** Открыть кейс: бросок на сервере (crypto.randomInt) и запись в историю */
  async open(streamerId: string, slot: number) {
    const row = await this.prisma.airdropCrate.findUnique({
      where: { streamerId_slot: { streamerId, slot } },
    });
    if (!row) throw new NotFoundException('Кейс не найден');
    const crate = this.toView(row);
    if (crate.items.length === 0) throw new BadRequestException('В кейсе нет скинов');

    const chances = effectiveChances(crate);
    const scaled = chances.map((c) => Math.max(0, Math.round(c * 100)));
    const total = scaled.reduce((a, b) => a + b, 0);
    let index = 0;
    if (total > 0) {
      let r = randomInt(total);
      while (r >= scaled[index]) {
        r -= scaled[index];
        index += 1;
      }
    }
    const item = crate.items[index];
    const drop = await this.prisma.airdropDrop.create({
      data: {
        streamerId,
        crateSlot: slot,
        crateName: crate.name,
        crateColor: PALETTES[crate.paletteId] ?? '#22C55E',
        item: item as unknown as Prisma.InputJsonValue,
        chancePct: chances[index],
      },
    });
    return { item, chancePct: chances[index], drop: this.dropView(drop) };
  }

  async history(streamerId: string) {
    const rows = await this.prisma.airdropDrop.findMany({
      where: { streamerId },
      orderBy: { droppedAt: 'desc' },
      take: HISTORY_LIMIT,
    });
    return rows.map((r) => this.dropView(r));
  }

  async clearHistory(streamerId: string) {
    await this.prisma.airdropDrop.deleteMany({ where: { streamerId } });
    return { ok: true };
  }

  private dropView(r: {
    id: string;
    crateSlot: number;
    crateName: string;
    crateColor: string;
    item: Prisma.JsonValue;
    chancePct: number;
    droppedAt: Date;
  }) {
    return {
      id: r.id,
      crateSlot: r.crateSlot,
      crateName: r.crateName,
      crateColor: r.crateColor,
      item: r.item as unknown as CrateItem,
      chancePct: r.chancePct,
      droppedAt: r.droppedAt.toISOString(),
    };
  }
}
