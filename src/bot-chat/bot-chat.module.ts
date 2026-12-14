import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { PublicGiveawayModule } from '../public-giveaway/public-giveaway.module.js';
import { RulesEngineModule } from '../rules-engine/rules-engine.module.js';
import { BotAuthService } from './bot-auth.service.js';
import { BotAuthController } from './bot-auth.controller.js';
import { BotChatEventSubService } from './bot-chat-eventsub.service.js';
import { BotChatSenderService } from './bot-chat-sender.service.js';
import { ChannelBotController } from './channel-bot.controller.js';
import { ChannelBotService } from './channel-bot.service.js';

/**
 * Чтение чата публичных розыгрышей через EventSub на токене бот-аккаунта.
 * Экспортирует BotChatEventSubService — IRC использует isActive() как фолбэк-гейт.
 */
@Module({
  imports: [PrismaModule, RedisModule, CryptoModule, PublicGiveawayModule, RulesEngineModule],
  controllers: [BotAuthController, ChannelBotController],
  providers: [BotAuthService, BotChatEventSubService, BotChatSenderService, ChannelBotService],
  exports: [BotChatEventSubService, BotAuthService, BotChatSenderService, ChannelBotService],
})
export class BotChatModule {}
