import { IsOptional, IsString, MaxLength } from 'class-validator';

export class BlockUserDto {
  @IsString()
  twitchUserId!: string;

  @IsString()
  @MaxLength(50)
  twitchUsername!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
