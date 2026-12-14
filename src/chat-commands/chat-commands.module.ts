import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { BotChatModule } from '../bot-chat/bot-chat.module.js';
import { TwitchChatModule } from '../twitch-chat/twitch-chat.module.js';
import { ChatCommandsController } from './chat-commands.controller.js';
import { ChatCommandsService } from './chat-commands.service.js';
import { ChatCommandRunnerService } from './chat-command-runner.service.js';

/**
 * Команды в чате: свои команды стримера + встроенные !watchtime / !рег / !команды.
 * Отвечает бот сайта; читает чат BotChatEventSubService (обработчик регистрируется в нём — без цикла модулей).
 */
@Module({
  imports: [PrismaModule, RedisModule, BotChatModule, TwitchChatModule],
  controllers: [ChatCommandsController],
  providers: [ChatCommandsService, ChatCommandRunnerService],
})
export class ChatCommandsModule {}
