import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { ChatCommand } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  COOLDOWN_MIN_SEC,
  MAX_COMMANDS,
  clampCooldown,
  commandNameError,
  isCommandAccess,
  normalizeCommandName,
  responseError,
} from './chat-commands.rules.js';

export interface CommandInput {
  name?: unknown;
  response?: unknown;
  access?: unknown;
  cooldownSec?: unknown;
  userCooldownSec?: unknown;
  enabled?: unknown;
}

/** Что нужно боту по каналу — кешируется, чтобы не ходить в базу на каждое «!» в чате */
export interface ChannelCommandConfig {
  streamerId: string;
  channelName: string;
  botWatchtime: boolean;
  botStreak: boolean;
  commands: Map<string, ChatCommand>;
}

const CACHE_TTL_MS = 60_000;

@Injectable()
export class ChatCommandsService {
  private readonly cache = new Map<string, { at: number; config: ChannelCommandConfig | null }>();

  constructor(private readonly prisma: PrismaService) {}

  list(streamerId: string): Promise<ChatCommand[]> {
    return this.prisma.chatCommand.findMany({
      where: { streamerId },
      orderBy: { name: 'asc' },
    });
  }

  async create(streamerId: string, input: CommandInput): Promise<ChatCommand> {
    const name = normalizeCommandName(typeof input.name === 'string' ? input.name : '');
    const nameErr = commandNameError(name);
    if (nameErr) throw new BadRequestException(nameErr);
    const response = typeof input.response === 'string' ? input.response.trim() : '';
    const respErr = responseError(response);
    if (respErr) throw new BadRequestException(respErr);

    const count = await this.prisma.chatCommand.count({ where: { streamerId } });
    if (count >= MAX_COMMANDS) throw new BadRequestException(`Не больше ${MAX_COMMANDS} команд на канал`);
    const exists = await this.prisma.chatCommand.findUnique({
      where: { streamerId_name: { streamerId, name } },
    });
    if (exists) throw new BadRequestException(`Команда !${name} уже есть`);

    const row = await this.prisma.chatCommand.create({
      data: {
        streamerId,
        name,
        response,
        access: isCommandAccess(input.access) ? input.access : 'everyone',
        cooldownSec: clampCooldown(input.cooldownSec, 10, COOLDOWN_MIN_SEC),
        userCooldownSec: clampCooldown(input.userCooldownSec, 0),
        enabled: typeof input.enabled === 'boolean' ? input.enabled : true,
      },
    });
    await this.invalidateStreamer(streamerId);
    return row;
  }

  async update(streamerId: string, id: string, input: CommandInput): Promise<ChatCommand> {
    const current = await this.prisma.chatCommand.findFirst({ where: { id, streamerId } });
    if (!current) throw new NotFoundException('Команда не найдена');

    const data: Partial<ChatCommand> = {};
    if (input.name !== undefined) {
      const name = normalizeCommandName(typeof input.name === 'string' ? input.name : '');
      const nameErr = commandNameError(name);
      if (nameErr) throw new BadRequestException(nameErr);
      if (name !== current.name) {
        const taken = await this.prisma.chatCommand.findUnique({
          where: { streamerId_name: { streamerId, name } },
        });
        if (taken) throw new BadRequestException(`Команда !${name} уже есть`);
      }
      data.name = name;
    }
    if (input.response !== undefined) {
      const response = typeof input.response === 'string' ? input.response.trim() : '';
      const respErr = responseError(response);
      if (respErr) throw new BadRequestException(respErr);
      data.response = response;
    }
    if (input.access !== undefined && isCommandAccess(input.access)) data.access = input.access;
    if (input.cooldownSec !== undefined)
      data.cooldownSec = clampCooldown(input.cooldownSec, current.cooldownSec, COOLDOWN_MIN_SEC);
    if (input.userCooldownSec !== undefined)
      data.userCooldownSec = clampCooldown(input.userCooldownSec, current.userCooldownSec);
    if (typeof input.enabled === 'boolean') data.enabled = input.enabled;

    const row = await this.prisma.chatCommand.update({ where: { id }, data });
    await this.invalidateStreamer(streamerId);
    return row;
  }

  async remove(streamerId: string, id: string): Promise<void> {
    const res = await this.prisma.chatCommand.deleteMany({ where: { id, streamerId } });
    if (res.count === 0) throw new NotFoundException('Команда не найдена');
    await this.invalidateStreamer(streamerId);
  }

  /** Из чата (!addcom / !editcom / !delcom): по имени */
  async upsertByName(
    streamerId: string,
    rawName: string,
    response: string,
    mode: 'add' | 'edit',
  ): Promise<{ ok: boolean; message: string }> {
    const name = normalizeCommandName(rawName);
    const existing = await this.prisma.chatCommand.findUnique({
      where: { streamerId_name: { streamerId, name } },
    });
    try {
      if (mode === 'add') {
        if (existing) return { ok: false, message: `!${name} уже есть — измени через !editcom` };
        await this.create(streamerId, { name, response });
        return { ok: true, message: `Команда !${name} добавлена` };
      }
      if (!existing) return { ok: false, message: `Команды !${name} нет` };
      await this.update(streamerId, existing.id, { response });
      return { ok: true, message: `Команда !${name} изменена` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Не получилось' };
    }
  }

  async removeByName(streamerId: string, rawName: string): Promise<{ ok: boolean; message: string }> {
    const name = normalizeCommandName(rawName);
    const res = await this.prisma.chatCommand.deleteMany({ where: { streamerId, name } });
    if (res.count === 0) return { ok: false, message: `Команды !${name} нет` };
    await this.invalidateStreamer(streamerId);
    return { ok: true, message: `Команда !${name} удалена` };
  }

  async bumpUses(id: string): Promise<number> {
    const row = await this.prisma.chatCommand.update({
      where: { id },
      data: { uses: { increment: 1 } },
      select: { uses: true },
    });
    return row.uses;
  }

  /** Настройки канала для бота (кеш 60 с; null — канала нет или он выключен) */
  async configForChannel(channelId: string): Promise<ChannelCommandConfig | null> {
    const hit = this.cache.get(channelId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.config;

    const streamer = await this.prisma.streamer.findUnique({
      where: { twitchChannelId: channelId },
      select: {
        id: true,
        twitchChannelName: true,
        twitchUsername: true,
        isActive: true,
        botEnabled: true,
        botCommands: true,
        botWatchtime: true,
        botStreak: true,
        chatCommands: { where: { enabled: true } },
      },
    });
    const config: ChannelCommandConfig | null =
      streamer && streamer.isActive && streamer.botEnabled && streamer.botCommands
        ? {
            streamerId: streamer.id,
            channelName: streamer.twitchUsername || streamer.twitchChannelName,
            botWatchtime: streamer.botWatchtime,
            botStreak: streamer.botStreak,
            commands: new Map(streamer.chatCommands.map((c) => [c.name, c])),
          }
        : null;
    this.cache.set(channelId, { at: Date.now(), config });
    return config;
  }

  /** Сбросить кеш канала после правок стримера */
  async invalidateStreamer(streamerId: string): Promise<void> {
    const row = await this.prisma.streamer.findUnique({
      where: { id: streamerId },
      select: { twitchChannelId: true },
    });
    if (row) this.cache.delete(row.twitchChannelId);
  }

  invalidateChannel(channelId: string): void {
    this.cache.delete(channelId);
  }
}
