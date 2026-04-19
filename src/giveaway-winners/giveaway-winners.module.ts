import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { WinnersModule } from '../winners/winners.module';
import { SelectWinnerUseCase } from './select-winner.use-case';

@Module({
  imports: [PrismaModule, RedisModule, WinnersModule],
  providers: [SelectWinnerUseCase],
  exports: [SelectWinnerUseCase],
})
export class GiveawayWinnersModule {}
