import { Module, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { GiveawayMetricsService } from './giveaway-metrics.service';
import { MonitoringController } from './monitoring.controller';
import { RedisModule } from '../redis/redis.module';
import { ParticipantsModule } from '../participants/participants.module';
import { CHAT_MESSAGES_QUEUE } from '../twitch-chat/constants';
import { PARTICIPANT_VALIDATION_QUEUE } from '../participants/constants';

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
