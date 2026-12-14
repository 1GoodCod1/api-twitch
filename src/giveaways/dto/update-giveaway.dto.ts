import {
  IsString,
  IsOptional,
  IsInt,
  Min,
  Max,
  IsEnum,
  IsObject,
  MaxLength,
} from 'class-validator';
import { GiveawayStatus, GiveawayType, Prisma } from '@prisma/client';
import { GiveawayRulesDto } from './create-giveaway.dto.js';
import { Transform } from 'class-transformer';

export class UpdateGiveawayDto {
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'Title cannot exceed 200 characters' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Description cannot exceed 2000 characters' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  duration?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3)
  winnersCount?: number;

  @IsOptional()
  @IsEnum(GiveawayType)
  type?: GiveawayType;

  @IsOptional()
  @IsEnum(GiveawayStatus)
  status?: GiveawayStatus;

  @IsOptional()
  @IsObject()
  settings?: Prisma.InputJsonValue;

  @IsOptional()
  @IsObject()
  rules?: GiveawayRulesDto;
}
