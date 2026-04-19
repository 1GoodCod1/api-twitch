import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { ChannelPointsRedemptionService } from './channel-points-redemption.service.js';
import { ChannelPointsEventSubService } from './channel-points-eventsub.service.js';
import { ChannelPointsWebhookController } from './channel-points-webhook.controller.js';

@Module({
  imports: [ConfigModule, PrismaModule, RedisModule, CryptoModule],
  controllers: [ChannelPointsWebhookController],
  providers: [ChannelPointsRedemptionService, ChannelPointsEventSubService],
  exports: [ChannelPointsEventSubService],
})
export class ChannelPointsModule {}
