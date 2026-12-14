import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { StreamerBlockedUsersModule } from '../streamer-blocked-users/streamer-blocked-users.module.js';
import { RadarService } from './radar.service.js';

/** Радар твинков: анализ участников раздач и розыгрышей */
@Module({
  imports: [PrismaModule, RedisModule, TwitchModule, StreamerBlockedUsersModule],
  providers: [RadarService],
  exports: [RadarService],
})
export class RadarModule {}
