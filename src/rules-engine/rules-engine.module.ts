import { Module } from '@nestjs/common';
import { RulesEngineService } from './rules-engine.service.js';
import { RedisModule } from '../redis/redis.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';

@Module({
  imports: [RedisModule, TwitchModule, PrismaModule],
  providers: [RulesEngineService],
  exports: [RulesEngineService],
})
export class RulesEngineModule {}
