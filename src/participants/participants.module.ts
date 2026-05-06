import { Module, forwardRef } from '@nestjs/common';
import { ParticipantsService } from './participants.service.js';
import { ParticipantsController } from './participants.controller.js';
import { ParticipantRegistrationService } from './participant-registration.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { GiveawaysModule } from '../giveaways/giveaways.module.js';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    forwardRef(() => GiveawaysModule),
  ],
  controllers: [ParticipantsController],
  providers: [
    ParticipantsService,
    ParticipantRegistrationService,
  ],
  exports: [
    ParticipantsService,
    ParticipantRegistrationService,
  ],
})
export class ParticipantsModule {}
