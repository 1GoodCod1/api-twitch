import { IsIn } from 'class-validator';

export const REROLL_REASONS = ['COOLDOWN', 'TWINK', 'NO_RESPONSE', 'SUSPICIOUS'] as const;
export type RerollReasonCode = (typeof REROLL_REASONS)[number];

export class RerollWinnerDto {
  @IsIn(REROLL_REASONS)
  reason!: RerollReasonCode;
}
