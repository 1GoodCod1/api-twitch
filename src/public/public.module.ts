import { Module } from '@nestjs/common';
import { PublicController } from './public.controller';
import { PublicService } from './public.service';
import { TwitchModule } from '../twitch/twitch.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { WinnersModule } from '../winners/winners.module';
import { BruteForceGuard } from '../common/guards/brute-force.guard';

@Module({
  imports: [TwitchModule, PrismaModule, RedisModule, WinnersModule],
  controllers: [PublicController],
  providers: [PublicService, BruteForceGuard],
  exports: [PublicService],
})
export class PublicModule {}
