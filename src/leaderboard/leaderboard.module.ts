import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { LeaderboardController } from './leaderboard.controller.js';
import { LeaderboardService } from './leaderboard.service.js';
import { StreamerProfileService } from './streamer-profile.service.js';

@Module({
  imports: [PrismaModule, RedisModule],
  controllers: [LeaderboardController],
  providers: [LeaderboardService, StreamerProfileService],
})
export class LeaderboardModule {}
