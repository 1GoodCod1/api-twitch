import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { TwitchChatService } from './twitch-chat.service.js';
import { TwitchChatController } from './twitch-chat.controller.js';
import { TwitchIrcService } from './twitch-irc.service.js';
import { GiveawayChatRuntimeService } from './giveaway-chat-runtime.service.js';
import { ChatMessageArchiveService } from './chat-message-archive.service.js';
import { TwitchChatGiveawayRedisListenerService } from './twitch-chat-giveaway-redis-listener.service.js';
import { TwitchChatMessageProcessorService } from './twitch-chat-message-processor.service.js';
import { CHAT_MESSAGES_QUEUE } from './constants.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { ParticipantsModule } from '../participants/participants.module.js';
import { RulesEngineModule } from '../rules-engine/rules-engine.module.js';
import { WebsocketModule } from '../websocket/websocket.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { WinnersModule } from '../winners/winners.module.js';
import { StreamerBlockedUsersModule } from '../streamer-blocked-users/streamer-blocked-users.module.js';
import { PublicGiveawayModule } from '../public-giveaway/public-giveaway.module.js';
import { BotChatModule } from '../bot-chat/bot-chat.module.js';

@Module({
  imports: [
    BullModule.registerQueue({ name: CHAT_MESSAGES_QUEUE }),
    PrismaModule,
    RedisModule,
    ParticipantsModule,
    RulesEngineModule,
    WebsocketModule,
    TwitchModule,
    WinnersModule,
    StreamerBlockedUsersModule,
    PublicGiveawayModule,
    BotChatModule,
  ],
  controllers: [TwitchChatController],
  providers: [
    GiveawayChatRuntimeService,
    ChatMessageArchiveService,
    TwitchChatGiveawayRedisListenerService,
    TwitchChatMessageProcessorService,
    TwitchChatService,
    TwitchIrcService,
  ],
  exports: [TwitchChatService, GiveawayChatRuntimeService],
})
export class TwitchChatModule {}
