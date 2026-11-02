import { Module, forwardRef } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { WinnersModule } from '../winners/winners.module.js';
import { RulesEngineModule } from '../rules-engine/rules-engine.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { ParticipantsModule } from '../participants/participants.module.js';
import { SelectWinnerUseCase } from './select-winner.use-case.js';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    WinnersModule,
    RulesEngineModule,
    CryptoModule,
    forwardRef(() => ParticipantsModule),
  ],
  providers: [SelectWinnerUseCase],
  exports: [SelectWinnerUseCase],
})
export class GiveawayWinnersModule {}
