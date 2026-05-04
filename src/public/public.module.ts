import { Module } from '@nestjs/common';
import { PublicController } from './public.controller.js';
import { PublicService } from './public.service.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { WinnersModule } from '../winners/winners.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { BruteForceGuard } from '../common/guards/brute-force.guard.js';

@Module({
  imports: [TwitchModule, PrismaModule, RedisModule, WinnersModule, CryptoModule],
  controllers: [PublicController],
  providers: [PublicService, BruteForceGuard],
  exports: [PublicService],
})
export class PublicModule {}
