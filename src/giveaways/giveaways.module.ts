import { Module } from '@nestjs/common';
import { GiveawaysService } from './giveaways.service';
import { GiveawaysController } from './giveaways.controller';
import { GiveawayTimerManager } from './giveaway-timer.manager';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { ParticipantsModule } from '../participants/participants.module';
import { GiveawayWinnersModule } from '../giveaway-winners/giveaway-winners.module';
import { StreamersModule } from '../streamers/streamers.module';
import { RulesEngineModule } from '../rules-engine/rules-engine.module';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    ParticipantsModule,
    GiveawayWinnersModule,
    StreamersModule,
    RulesEngineModule,
  ],
  controllers: [GiveawaysController],
  providers: [GiveawayTimerManager, GiveawaysService],
  exports: [GiveawaysService],
})
export class GiveawaysModule {}
