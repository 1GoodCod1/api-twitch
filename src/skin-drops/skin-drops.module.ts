import { StreamerBlockedUsersModule } from '../streamer-blocked-users/streamer-blocked-users.module.js';
import { RadarModule } from '../radar/radar.module.js';
import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { FairnessModule } from '../fairness/fairness.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { AirdropModule } from '../airdrop/airdrop.module.js';
import { SkinDropsController } from './skin-drops.controller.js';
import { SkinDropsPublicController } from './skin-drops.public.controller.js';
import { SkinDropsService } from './skin-drops.service.js';
import { SteamLevelService } from './steam-level.service.js';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    AuthModule,
    FairnessModule,
    TwitchModule,
    AirdropModule,
    RadarModule,
    StreamerBlockedUsersModule,
  ],
  controllers: [SkinDropsController, SkinDropsPublicController],
  providers: [SkinDropsService, SteamLevelService],
})
export class SkinDropsModule {}
