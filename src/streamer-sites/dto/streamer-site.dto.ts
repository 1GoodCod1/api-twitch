import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/** Лого: пустая строка, https-ссылка или небольшой data URL картинки (фронт ужимает до 128px). */
const LOGO_PATTERN = /^$|^https:\/\/\S+$|^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const URL_PATTERN = /^$|^https?:\/\/\S+$/;

export class CreateStreamerSiteDto {
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Matches(URL_PATTERN, { message: 'url must start with http(s)://' })
  url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60_000)
  @Matches(LOGO_PATTERN, { message: 'logo must be an https link or an image data URL' })
  logo?: string;

  @IsOptional()
  @IsBoolean()
  inWheel?: boolean;
}

export class PatchStreamerSiteDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Matches(URL_PATTERN, { message: 'url must start with http(s)://' })
  url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60_000)
  @Matches(LOGO_PATTERN, { message: 'logo must be an https link or an image data URL' })
  logo?: string;

  @IsOptional()
  @IsBoolean()
  inWheel?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  sortOrder?: number;
}
