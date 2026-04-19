import { Module, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { ParticipantsService } from './participants.service';
import { ParticipantsController } from './participants.controller';
import { ParticipantRegistrationService } from './participant-registration.service';
import { ParticipantValidationService } from './participant-validation.service';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { GiveawaysModule } from '../giveaways/giveaways.module';
import { RulesEngineModule } from '../rules-engine/rules-engine.module';
import { PARTICIPANT_VALIDATION_QUEUE } from './constants';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    forwardRef(() => GiveawaysModule),
    forwardRef(() => RulesEngineModule),
    BullModule.registerQueue({
      name: PARTICIPANT_VALIDATION_QUEUE,
    }),
  ],
  controllers: [ParticipantsController],
  providers: [
    ParticipantsService,
    ParticipantRegistrationService,
    ParticipantValidationService,
  ],
  exports: [
    ParticipantsService,
    ParticipantRegistrationService,
    ParticipantValidationService,
  ],
})
export class ParticipantsModule {}
