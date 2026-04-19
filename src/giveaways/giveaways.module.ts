import { Module } from '@nestjs/common';
import { GiveawaysService } from './giveaways.service.js';
import { GiveawaysController } from './giveaways.controller.js';
import { GiveawayTimerManager } from './giveaway-timer.manager.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { ParticipantsModule } from '../participants/participants.module.js';
import { GiveawayWinnersModule } from '../giveaway-winners/giveaway-winners.module.js';
import { StreamersModule } from '../streamers/streamers.module.js';
import { RulesEngineModule } from '../rules-engine/rules-engine.module.js';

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
