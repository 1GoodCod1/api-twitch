import { Module, forwardRef } from '@nestjs/common';
import { WinnersService } from './winners.service';
import { WinnersController } from './winners.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { StreamersModule } from '../streamers/streamers.module';
import { TwitchModule } from '../twitch/twitch.module';
import { GiveawayWinnersModule } from '../giveaway-winners/giveaway-winners.module';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    StreamersModule,
    TwitchModule,
    forwardRef(() => GiveawayWinnersModule),
  ],
  controllers: [WinnersController],
  providers: [WinnersService],
  exports: [WinnersService],
})
export class WinnersModule {}
