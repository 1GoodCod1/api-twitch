import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { StreamerInvitesService } from './streamer-invites.service';
import { StreamerInvitesPublicController } from './streamer-invites.public.controller';
import { BruteForceGuard } from '../common/guards/brute-force.guard';

@Global()
@Module({
  imports: [PrismaModule],
  controllers: [StreamerInvitesPublicController],
  providers: [StreamerInvitesService, BruteForceGuard],
  exports: [StreamerInvitesService],
})
export class StreamerInvitesModule {}
