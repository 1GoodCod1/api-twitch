import { IsString, IsOptional, IsInt, Min, Max, IsEnum, IsObject, IsBoolean, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { GiveawayType, Prisma } from '@prisma/client';

export class GiveawayRulesDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  accountAgeDaysMin?: number;

  /** Только фолловеры, подписавшиеся за последние N дней (новейшие). */
  @IsOptional()
  @IsInt()
  @Min(1)
  followWithinDays?: number;

  @IsOptional()
  @IsBoolean()
  subOnly?: boolean;

  @IsOptional()
  @IsBoolean()
  excludeVip?: boolean;

  @IsOptional()
  @IsBoolean()
  excludeMod?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  messagesMin?: number;
}

export class CreateGiveawayDto {
  @IsString()
  @MaxLength(200, { message: 'Title cannot exceed 200 characters' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Description cannot exceed 2000 characters' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  duration?: number; // minutes, 0 = без таймера (завершение вручную)

  /**
   * Сколько победителей нужно выбрать в розыгрыше.
   * 1..3 — продуктовый лимит, согласован со стримером.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3)
  winnersCount?: number;

  @IsEnum(GiveawayType)
  type!: GiveawayType;

  @IsOptional()
  @IsObject()
  settings?: Prisma.InputJsonValue;

  @IsOptional()
  @IsObject()
  rules?: GiveawayRulesDto;
}
