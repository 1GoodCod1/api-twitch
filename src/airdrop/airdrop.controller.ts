import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { Streamer } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequireAssistantPermission } from '../auth/decorators/require-assistant-permission.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import {
  AirdropCatalogService,
  SKIN_CATEGORIES,
  SKIN_RARITIES,
  type SkinCategory,
  type SkinRarity,
} from './airdrop-catalog.service.js';
import { AirdropService } from './airdrop.service.js';

function slotOf(raw: string): number {
  const slot = Number(raw);
  if (![1, 2, 3].includes(slot)) throw new BadRequestException('Неверный кейс');
  return slot;
}

@Controller('streamer-airdrop')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class AirdropController {
  constructor(
    private readonly airdrop: AirdropService,
    private readonly catalog: AirdropCatalogService,
  ) {}

  /** Кейсы и история дропов */
  @Get()
  async state(@CurrentUser() streamer: Streamer) {
    const [crates, history] = await Promise.all([
      this.airdrop.crates(streamer.id),
      this.airdrop.history(streamer.id),
    ]);
    return { crates, history };
  }

  /** Каталог скинов CS2: поиск и фильтры на сервере, порциями */
  @Get('skins')
  async skins(
    @Query('q') q?: string,
    @Query('category') category?: string,
    @Query('weapon') weapon?: string,
    @Query('rarity') rarity?: string,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
  ) {
    const cat =
      category && (SKIN_CATEGORIES as readonly string[]).includes(category)
        ? (category as SkinCategory)
        : null;
    const rar =
      rarity && (SKIN_RARITIES as readonly string[]).includes(rarity)
        ? (rarity as SkinRarity)
        : null;
    return this.catalog.search({
      q: (q ?? '').slice(0, 60),
      category: cat,
      weapon: weapon ? weapon.slice(0, 40) : null,
      rarity: rar,
      offset: Math.min(5000, Math.max(0, parseInt(offset ?? '0', 10) || 0)),
      limit: Math.min(60, Math.max(1, parseInt(limit ?? '36', 10) || 36)),
    });
  }

  @Get('skins/facets')
  async facets() {
    return this.catalog.facets();
  }

  @Patch('crates/:slot')
  @RequireAssistantPermission('manageGiveaways')
  async update(
    @CurrentUser() streamer: Streamer,
    @Param('slot') slot: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.airdrop.update(streamer.id, slotOf(slot), {
      name: body?.name,
      autoChances: body?.autoChances,
      items: body?.items,
    });
  }

  @Post('crates/:slot/reset')
  @RequireAssistantPermission('manageGiveaways')
  async reset(@CurrentUser() streamer: Streamer, @Param('slot') slot: string) {
    return this.airdrop.reset(streamer.id, slotOf(slot));
  }

  @Post('crates/:slot/open')
  @RequireAssistantPermission('manageGiveaways')
  async open(@CurrentUser() streamer: Streamer, @Param('slot') slot: string) {
    return this.airdrop.open(streamer.id, slotOf(slot));
  }

  @Delete('history')
  @RequireAssistantPermission('manageGiveaways')
  async clear(@CurrentUser() streamer: Streamer) {
    return this.airdrop.clearHistory(streamer.id);
  }
}
