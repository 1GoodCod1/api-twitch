import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { StreamerBlockedUsersService } from './streamer-blocked-users.service.js';
import { StreamerBlockedUsersController } from './streamer-blocked-users.controller.js';

@Module({
  imports: [PrismaModule, RedisModule],
  providers: [StreamerBlockedUsersService],
  controllers: [StreamerBlockedUsersController],
  exports: [StreamerBlockedUsersService],
})
export class StreamerBlockedUsersModule {}
