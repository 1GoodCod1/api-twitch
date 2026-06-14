import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { PublicGiveawayModule } from '../public-giveaway/public-giveaway.module.js';
import { BotAuthService } from './bot-auth.service.js';
import { BotAuthController } from './bot-auth.controller.js';
import { BotChatEventSubService } from './bot-chat-eventsub.service.js';

/**
 * Чтение чата публичных розыгрышей через EventSub на токене бот-аккаунта.
 * Экспортирует BotChatEventSubService — IRC использует isActive() как фолбэк-гейт.
 */
@Module({
  imports: [PrismaModule, RedisModule, CryptoModule, PublicGiveawayModule],
  controllers: [BotAuthController],
  providers: [BotAuthService, BotChatEventSubService],
  exports: [BotChatEventSubService, BotAuthService],
})
export class BotChatModule {}
