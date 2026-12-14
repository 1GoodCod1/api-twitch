import { Module } from '@nestjs/common';
import { RulesEngineService } from './rules-engine.service.js';
import { ViewerStatsService } from './viewer-stats.service.js';
import { RedisModule } from '../redis/redis.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { WatchtimeService } from './watchtime.service.js';

@Module({
  imports: [RedisModule, TwitchModule, PrismaModule, CryptoModule],
  providers: [RulesEngineService, ViewerStatsService, WatchtimeService],
  exports: [RulesEngineService, ViewerStatsService, WatchtimeService],
})
export class RulesEngineModule {}
