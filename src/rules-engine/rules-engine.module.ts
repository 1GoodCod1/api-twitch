import { Module } from '@nestjs/common';
import { RulesEngineService } from './rules-engine.service';
import { RedisModule } from '../redis/redis.module';
import { TwitchModule } from '../twitch/twitch.module';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
  imports: [RedisModule, TwitchModule, PrismaModule],
  providers: [RulesEngineService],
  exports: [RulesEngineService],
})
export class RulesEngineModule {}
