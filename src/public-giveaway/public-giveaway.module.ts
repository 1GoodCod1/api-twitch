import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module.js';
import { PublicModule } from '../public/public.module.js';
import { PublicGiveawayController } from './public-giveaway.controller.js';
import { PublicGiveawayService } from './public-giveaway.service.js';
import { PublicGiveawayRuntimeService } from './public-giveaway-runtime.service.js';
import { PublicGiveawayChatProcessor } from './public-giveaway-chat.processor.js';
import { PublicGiveawayGateway } from './public-giveaway.gateway.js';

/**
 * Публичные (эфемерные) розыгрыши: всё в Redis, без Postgres и OAuth.
 * Runtime + Processor экспортируются для подключения к Bull-воркеру чата.
 */
@Module({
  imports: [RedisModule, PublicModule],
  controllers: [PublicGiveawayController],
  providers: [
    PublicGiveawayService,
    PublicGiveawayRuntimeService,
    PublicGiveawayChatProcessor,
    PublicGiveawayGateway,
  ],
  exports: [PublicGiveawayRuntimeService, PublicGiveawayChatProcessor],
})
export class PublicGiveawayModule {}
