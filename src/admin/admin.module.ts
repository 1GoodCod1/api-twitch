import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { StreamerInvitesModule } from '../streamer-invites/streamer-invites.module';
import { StreamerInvitesAdminController } from '../streamer-invites/streamer-invites.admin.controller';
import { AdminController } from './admin.controller';
import { AdminCrudService } from './admin-crud.service';
import { AdminReactAdminService } from './admin-react-admin.service';

@Module({
  imports: [ConfigModule, PrismaModule, StreamerInvitesModule],
  controllers: [StreamerInvitesAdminController, AdminController],
  providers: [AdminCrudService, AdminReactAdminService],
  exports: [AdminCrudService, AdminReactAdminService],
})
export class AdminModule {}
