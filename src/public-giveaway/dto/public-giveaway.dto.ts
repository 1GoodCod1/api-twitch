import { IsString, IsOptional, IsInt, IsBoolean, Min, Max, MaxLength, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { PUBG_MAX_DURATION_SEC, PUBG_MAX_WINNERS } from '../public-giveaway.constants.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreatePublicGiveawayDto {
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  @Transform(trim)
  channel!: string;

  /** Ключевое слово. Необязательно при anyMessage = true. */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  @Transform(trim)
  keyword?: string;

  /** true — участвует любой написавший сообщение (ключ не нужен). */
  @IsOptional()
  @IsBoolean()
  anyMessage?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(PUBG_MAX_DURATION_SEC)
  durationSec?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(PUBG_MAX_WINNERS)
  winnersCount?: number;
}

export class OwnerActionDto {
  @IsString()
  @MaxLength(128)
  ownerToken!: string;
}

export class DrawPublicGiveawayDto extends OwnerActionDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(PUBG_MAX_WINNERS)
  count?: number;
}
