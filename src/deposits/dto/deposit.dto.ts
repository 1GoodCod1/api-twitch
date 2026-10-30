import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class DepositTopupInput {
  @IsNumber()
  @Min(0.01)
  @Max(1_000_000_000)
  amount!: number;
}

export class DepositWithdrawalInput {
  @IsNumber()
  @Min(0.01)
  @Max(1_000_000_000)
  amount!: number;

  @IsIn(['winner', 'streamer'])
  who!: 'winner' | 'streamer';
}

export class CreateDepositDto {
  @IsOptional()
  @IsUUID()
  winnerId?: string;

  @IsString()
  @MaxLength(80)
  nick!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  site?: string;

  @IsIn(['RUB', 'USD'])
  currency!: 'RUB' | 'USD';

  @IsNumber()
  @Min(0.01)
  @Max(1_000_000_000)
  deposit!: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DepositTopupInput)
  topups?: DepositTopupInput[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DepositWithdrawalInput)
  withdrawals?: DepositWithdrawalInput[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class PatchDepositDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  site?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsNumber()
  @Min(0.01)
  @Max(1_000_000_000)
  addTopup?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => DepositWithdrawalInput)
  addWithdrawal?: DepositWithdrawalInput;
}
