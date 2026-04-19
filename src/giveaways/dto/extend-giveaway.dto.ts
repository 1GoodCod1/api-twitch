import { IsInt, Min, Max } from 'class-validator';

export class ExtendGiveawayDto {
  /** Сколько минут добавить к текущему времени окончания (1–120) */
  @IsInt()
  @Min(1)
  @Max(120)
  additionalMinutes!: number;
}
