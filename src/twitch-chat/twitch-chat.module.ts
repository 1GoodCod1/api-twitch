import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { TwitchChatService } from './twitch-chat.service';
import { TwitchChatController } from './twitch-chat.controller';
import { TwitchIrcService } from './twitch-irc.service';
import { CHAT_MESSAGES_QUEUE } from './constants';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { ParticipantsModule } from '../participants/participants.module';
import { RulesEngineModule } from '../rules-engine/rules-engine.module';
import { WebsocketModule } from '../websocket/websocket.module';
import { TwitchModule } from '../twitch/twitch.module';
import { WinnersModule } from '../winners/winners.module';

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
