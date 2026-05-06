import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { WinnersModule } from '../winners/winners.module.js';
import { RulesEngineModule } from '../rules-engine/rules-engine.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { SelectWinnerUseCase } from './select-winner.use-case.js';

@Module({
  imports: [PrismaModule, RedisModule, WinnersModule, RulesEngineModule, CryptoModule],
  providers: [SelectWinnerUseCase],
  exports: [SelectWinnerUseCase],
})
export class GiveawayWinnersModule {}
