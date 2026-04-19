import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { StreamerInvitesModule } from '../streamer-invites/streamer-invites.module';
import { StreamerInvitesAdminController } from '../streamer-invites/streamer-invites.admin.controller';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';

@Module({
  imports: [ConfigModule, PrismaModule, StreamerInvitesModule],
  /** StreamerInvitesAdminController раньше AdminController — литеральный `streamer-invites` vs `:resource`. */
  controllers: [StreamerInvitesAdminController, AdminController],
  providers: [AdminService],
  exports: [AdminService],
})
export class AdminModule {}
