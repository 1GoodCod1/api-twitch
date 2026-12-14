import { IsString, MinLength, MaxLength, Matches } from 'class-validator';
import { Transform } from 'class-transformer';

export class TwitchUsernameParamDto {
  @IsString()
  @MinLength(4, { message: 'Username must be at least 4 characters' })
  @MaxLength(25, { message: 'Username cannot exceed 25 characters' })
  @Matches(/^[a-zA-Z0-9_]+$/, {
    message: 'Username can only contain letters, numbers, and underscores',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  username!: string;
}

export class TwitchSearchQueryDto {
  @IsString()
  @MinLength(3, { message: 'Search query must be at least 3 characters' })
  @MaxLength(50, { message: 'Search query cannot exceed 50 characters' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  q!: string;
}
