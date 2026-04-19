import { IsString, MaxLength, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';

export class UpdateNoteDto {
  @IsString()
  @MinLength(1, { message: 'Note cannot be empty' })
  @MaxLength(5000, { message: 'Note cannot exceed 5000 characters' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  note!: string;
}
