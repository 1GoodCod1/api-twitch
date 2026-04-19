import { Module, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { ParticipantsService } from './participants.service.js';
import { ParticipantsController } from './participants.controller.js';
import { ParticipantRegistrationService } from './participant-registration.service.js';
import { ParticipantValidationService } from './participant-validation.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { GiveawaysModule } from '../giveaways/giveaways.module.js';
import { RulesEngineModule } from '../rules-engine/rules-engine.module.js';
import { PARTICIPANT_VALIDATION_QUEUE } from './constants.js';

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
