import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { TwitchChatService } from './twitch-chat.service.js';
import { TwitchChatController } from './twitch-chat.controller.js';
import { TwitchIrcService } from './twitch-irc.service.js';
import { CHAT_MESSAGES_QUEUE } from './constants.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { ParticipantsModule } from '../participants/participants.module.js';
import { RulesEngineModule } from '../rules-engine/rules-engine.module.js';
import { WebsocketModule } from '../websocket/websocket.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { WinnersModule } from '../winners/winners.module.js';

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
  ],
  controllers: [TwitchChatController],
  providers: [TwitchChatService, TwitchIrcService],
  exports: [TwitchChatService],
})
export class TwitchChatModule {}
