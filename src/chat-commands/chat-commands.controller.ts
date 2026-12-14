import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import type { Streamer } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequireAssistantPermission } from '../auth/decorators/require-assistant-permission.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { ChatCommandsService, type CommandInput } from './chat-commands.service.js';
import { COMMAND_PRESETS, MAX_COMMANDS, RESPONSE_MAX } from './chat-commands.rules.js';

/** Свои команды стримера в чате: список, добавить, изменить, удалить. */
@Controller('channel-bot/commands')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class ChatCommandsController {
  constructor(private readonly commands: ChatCommandsService) {}

  @Get()
  async list(@CurrentUser() streamer: Streamer) {
    return {
      commands: await this.commands.list(streamer.id),
      presets: COMMAND_PRESETS,
      limits: { maxCommands: MAX_COMMANDS, responseMax: RESPONSE_MAX },
    };
  }

  @Post()
  @RequireAssistantPermission('manageBot')
  create(@CurrentUser() streamer: Streamer, @Body() body: CommandInput) {
    return this.commands.create(streamer.id, body ?? {});
  }

  @Patch(':id')
  @RequireAssistantPermission('manageBot')
  update(@CurrentUser() streamer: Streamer, @Param('id') id: string, @Body() body: CommandInput) {
    return this.commands.update(streamer.id, id, body ?? {});
  }

  @Delete(':id')
  @RequireAssistantPermission('manageBot')
  async remove(@CurrentUser() streamer: Streamer, @Param('id') id: string) {
    await this.commands.remove(streamer.id, id);
    return { ok: true };
  }
}
