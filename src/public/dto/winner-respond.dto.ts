import { IsString, MinLength, MaxLength, Matches } from 'class-validator';
import { Transform } from 'class-transformer';

export class WinnerRespondDto {
  @IsString()
  @MinLength(1, { message: 'Message cannot be empty' })
  @MaxLength(500, { message: 'Message cannot exceed 500 characters' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  message!: string;
}

export class WinnerTokenParamDto {
  @IsString()
  @MinLength(32, { message: 'Invalid token format' })
  @MaxLength(64, { message: 'Invalid token format' })
  @Matches(/^[a-f0-9]+$/, { message: 'Token must be a hexadecimal string' })
  token!: string;
}
