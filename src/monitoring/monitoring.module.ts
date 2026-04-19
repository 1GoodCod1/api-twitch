import { Module, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { GiveawayMetricsService } from './giveaway-metrics.service.js';
import { MonitoringController } from './monitoring.controller.js';
import { RedisModule } from '../redis/redis.module.js';
import { ParticipantsModule } from '../participants/participants.module.js';
import { CHAT_MESSAGES_QUEUE } from '../twitch-chat/constants.js';
import { PARTICIPANT_VALIDATION_QUEUE } from '../participants/constants.js';

@Module({
  imports: [
    RedisModule,
    forwardRef(() => ParticipantsModule),
    BullModule.registerQueue(
      { name: CHAT_MESSAGES_QUEUE },
      { name: PARTICIPANT_VALIDATION_QUEUE },
    ),
  ],
  controllers: [MonitoringController],
  providers: [GiveawayMetricsService],
  exports: [GiveawayMetricsService],
})
export class MonitoringModule {}
