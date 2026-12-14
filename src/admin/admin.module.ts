import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { GiveawaysModule } from '../giveaways/giveaways.module.js';
import { StreamerInvitesModule } from '../streamer-invites/streamer-invites.module.js';
import { StreamerInvitesAdminController } from '../streamer-invites/streamer-invites.admin.controller.js';
import { AdminController } from './admin.controller.js';
import { AdminPanelController } from './admin-panel.controller.js';
import { AdminCrudService } from './admin-crud.service.js';
import { AdminReactAdminService } from './admin-react-admin.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminPanelService } from './admin-panel.service.js';

@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    RedisModule,
    AuthModule,
    GiveawaysModule,
    StreamerInvitesModule,
  ],
  // Порядок важен: литеральные пути `admin/panel/...` и `admin/streamer-invites` раньше `admin/:resource`
  controllers: [AdminPanelController, StreamerInvitesAdminController, AdminController],
  providers: [AdminCrudService, AdminReactAdminService, AdminAuditService, AdminPanelService],
  exports: [AdminCrudService, AdminReactAdminService, AdminAuditService],
})
export class AdminModule {}
