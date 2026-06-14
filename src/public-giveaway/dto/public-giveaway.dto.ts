import {
  IsString,
  IsOptional,
  IsInt,
  IsBoolean,
  Min,
  Max,
  MaxLength,
  MinLength,
  Matches,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { PUBG_MAX_DURATION_SEC, PUBG_MAX_WINNERS } from '../public-giveaway.constants.js';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreatePublicGiveawayDto {
  @IsString()
  @MinLength(4)
  @MaxLength(25)
  @Matches(/^[a-zA-Z0-9_]+$/, { message: 'Ник канала может содержать только буквы, цифры и _' })
  @Transform(trim)
  channel!: string;

  /** Ключевое слово. Необязательно при anyMessage = true. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(/^[^\r\n\x00-\x1f]+$/, { message: 'Недопустимые символы в ключевом слове' })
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

  /** Honeypot: должно оставаться пустым. */
  @IsOptional()
  @IsString()
  @MaxLength(0)
  _hp?: string;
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
