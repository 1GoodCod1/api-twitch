import {
  IsString,
  IsInt,
  IsOptional,
  IsBoolean,
  IsIn,
  MaxLength,
  Min,
  Max,
} from 'class-validator';

export class StartGiveawayDto {
  @IsString()
  @MaxLength(500)
  title!: string;

  /** 0 = manual mode (no auto-end), otherwise 1s..7days (matches frontend max of 10080 minutes). */
  @IsInt()
  @Min(0)
  @Max(604_800)
  durationSeconds!: number;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3)
  winnersCount?: number;

  @IsOptional()
  @IsIn(['CHAT', 'FM', 'SUB'])
  type?: 'CHAT' | 'FM' | 'SUB';

  @IsOptional()
  @IsIn(['keyword', 'any_message'])
  entryMode?: 'keyword' | 'any_message';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  keyword?: string;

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
  @Max(3650)
  followWithinDays?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  accountAgeDaysMin?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000)
  messagesMin?: number;
}
