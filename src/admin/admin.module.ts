import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StreamerInvitesModule } from '../streamer-invites/streamer-invites.module.js';
import { StreamerInvitesAdminController } from '../streamer-invites/streamer-invites.admin.controller.js';
import { AdminController } from './admin.controller.js';
import { AdminCrudService } from './admin-crud.service.js';
import { AdminReactAdminService } from './admin-react-admin.service.js';

@Module({
  imports: [ConfigModule, PrismaModule, StreamerInvitesModule],
  controllers: [StreamerInvitesAdminController, AdminController],
  providers: [AdminCrudService, AdminReactAdminService],
  exports: [AdminCrudService, AdminReactAdminService],
})
export class AdminModule {}
