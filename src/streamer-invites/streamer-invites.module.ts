import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StreamerInvitesService } from './streamer-invites.service.js';
import { StreamerInvitesPublicController } from './streamer-invites.public.controller.js';
import { BruteForceGuard } from '../common/guards/brute-force.guard.js';

@Global()
@Module({
  imports: [PrismaModule],
  controllers: [StreamerInvitesPublicController],
  providers: [StreamerInvitesService, BruteForceGuard],
  exports: [StreamerInvitesService],
})
export class StreamerInvitesModule {}
