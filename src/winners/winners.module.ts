import { Module, forwardRef } from '@nestjs/common';
import { WinnersService } from './winners.service.js';
import { WinnerFollowsService } from './winner-follows.service.js';
import { WinnersController } from './winners.controller.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { StreamersModule } from '../streamers/streamers.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { GiveawayWinnersModule } from '../giveaway-winners/giveaway-winners.module.js';
import { StreamerBlockedUsersModule } from '../streamer-blocked-users/streamer-blocked-users.module.js';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    StreamersModule,
    TwitchModule,
    CryptoModule,
    StreamerBlockedUsersModule,
    forwardRef(() => GiveawayWinnersModule),
  ],
  controllers: [WinnersController],
  providers: [WinnersService, WinnerFollowsService],
  exports: [WinnersService],
})
export class WinnersModule {}
