import { Injectable, OnModuleInit } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import {
  BotChatEventSubService,
  type BotChatMessage,
} from '../bot-chat/bot-chat-eventsub.service.js';
import { BotChatSenderService } from '../bot-chat/bot-chat-sender.service.js';
import { ChannelBotService } from '../bot-chat/channel-bot.service.js';
import { GiveawayChatRuntimeService } from '../twitch-chat/giveaway-chat-runtime.service.js';
import {
  getChatEntryModeNormalized,
  getChatKeywordTrimmed,
  isAnyMessageChatEntry,
  isChannelPointsChatEntry,
} from '../twitch-chat/giveaway-settings-chat.util.js';
import { ChatCommandsService, type ChannelCommandConfig } from './chat-commands.service.js';
import {
  BUILTIN_NAMES,
  COOLDOWN_MIN_SEC,
  canUse,
  renderResponse,
  viewerLevel,
} from './chat-commands.rules.js';

/** Паузы встроенных команд, сек */
const WATCHTIME_USER_CD = 30;
const BUILTIN_CHANNEL_CD = 10;

function is(name: string, list: readonly string[]): boolean {
  return list.includes(name);
}

function formatMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} мин`;
  return m === 0 ? `${h} ч` : `${h} ч ${m} мин`;
}

/**
 * Обработка «!»-сообщений на каналах с включёнными ботом и командами:
 * встроенные !watchtime / !рег / !команды, свои команды стримера, !addcom / !editcom / !delcom для модераторов.
 */
@Injectable()
export class ChatCommandRunnerService implements OnModuleInit {
  constructor(
    private readonly botChat: BotChatEventSubService,
    private readonly sender: BotChatSenderService,
    private readonly commands: ChatCommandsService,
    private readonly channelBot: ChannelBotService,
    private readonly giveawayRuntime: GiveawayChatRuntimeService,
    private readonly redis: RedisService,
  ) {}

  onModuleInit(): void {
    this.botChat.registerCommandHandler((msg) => this.handle(msg));
  }

  /** true — пауза свободна и сразу занята на ttl секунд */
  private async takeCooldown(key: string, ttl: number): Promise<boolean> {
    if (ttl <= 0) return true;
    const res = await this.redis.getClient().set(key, '1', 'EX', ttl, 'NX');
    return res === 'OK';
  }

  async handle(msg: BotChatMessage): Promise<void> {
    const match = /^!(\S{1,25})(?:\s+(.*))?$/su.exec(msg.text);
    if (!match) return;
    const name = match[1].toLowerCase();
    const args = (match[2] ?? '').trim();

    const config = await this.commands.configForChannel(msg.channelId);
    if (!config) return;
    const level = viewerLevel(msg.badges);

    if (is(name, BUILTIN_NAMES.add) || is(name, BUILTIN_NAMES.edit) || is(name, BUILTIN_NAMES.del)) {
      if (!level.mod) return;
      await this.manage(msg, config, name, args);
      return;
    }
    if (is(name, BUILTIN_NAMES.watchtime)) return this.watchtime(msg, config);
    if (is(name, BUILTIN_NAMES.reg)) return this.reg(msg);
    if (is(name, BUILTIN_NAMES.list)) return this.list(msg, config);

    const cmd = config.commands.get(name);
    if (!cmd || !cmd.enabled) return;
    if (!canUse(cmd.access, msg.badges)) return;

    // Модераторы и стример — без пауз
    if (!level.mod) {
      const userOk = await this.takeCooldown(
        `chatcmd:ucd:${msg.channelId}:${cmd.name}:${msg.chatterId}`,
        cmd.userCooldownSec,
      );
      if (!userOk) return;
      const chanOk = await this.takeCooldown(
        `chatcmd:cd:${msg.channelId}:${cmd.name}`,
        Math.max(COOLDOWN_MIN_SEC, cmd.cooldownSec),
      );
      if (!chanOk) return;
    }

    const count = await this.commands.bumpUses(cmd.id).catch(() => cmd.uses + 1);
    const touserRaw = args.split(/\s+/)[0]?.replace(/^@+/, '') ?? '';
    const text = renderResponse(cmd.response, {
      user: msg.chatterName,
      touser: touserRaw || msg.chatterName,
      count,
      channel: config.channelName,
    });
    await this.sender.send(msg.channelId, text);
  }

  private async manage(
    msg: BotChatMessage,
    config: ChannelCommandConfig,
    builtin: string,
    args: string,
  ): Promise<void> {
    const [rawName = '', ...rest] = args.split(/\s+/);
    const response = rest.join(' ').trim();
    if (!rawName) {
      await this.sender.send(
        msg.channelId,
        is(builtin, BUILTIN_NAMES.del) ? 'Так: !delcom !имя' : `Так: !${builtin} !имя текст ответа`,
        msg.messageId,
      );
      return;
    }
    const res = is(builtin, BUILTIN_NAMES.del)
      ? await this.commands.removeByName(config.streamerId, rawName)
      : await this.commands.upsertByName(
          config.streamerId,
          rawName,
          response,
          is(builtin, BUILTIN_NAMES.add) ? 'add' : 'edit',
        );
    this.commands.invalidateChannel(msg.channelId);
    await this.sender.send(msg.channelId, res.message, msg.messageId);
  }

  private async watchtime(msg: BotChatMessage, config: ChannelCommandConfig): Promise<void> {
    if (!(await this.takeCooldown(`chatcmd:ucd:${msg.channelId}:watchtime:${msg.chatterId}`, WATCHTIME_USER_CD)))
      return;
    if (!config.botWatchtime && !config.botStreak) {
      await this.sender.send(msg.channelId, 'На этом канале время просмотра не считается', msg.messageId);
      return;
    }
    const facts = await this.channelBot.viewerFacts(config.streamerId, msg.channelId, msg.chatterId);
    const parts: string[] = [];
    if (config.botWatchtime) parts.push(`ты смотришь канал ${formatMinutes(facts.watchtimeMinutes)}`);
    if (config.botStreak) {
      parts.push(
        facts.currentStreak > 0
          ? `серия ${facts.currentStreak} эфиров подряд (рекорд ${Math.max(facts.bestStreak, facts.currentStreak)})`
          : 'серии эфиров пока нет',
      );
    }
    await this.sender.send(msg.channelId, `${msg.chatterName}, ${parts.join(', ')}`, msg.messageId);
  }

  private async reg(msg: BotChatMessage): Promise<void> {
    if (!(await this.takeCooldown(`chatcmd:cd:${msg.channelId}:reg`, BUILTIN_CHANNEL_CD))) return;
    const ids = this.giveawayRuntime.getActiveGiveawayIdsForChannel(msg.channelId);
    for (const id of ids ?? []) {
      const g = await this.giveawayRuntime.getGiveawayCached(id);
      if (!g || g.status !== 'ACTIVE') continue;
      const title = g.title ? `«${g.title}» ` : '';
      let how: string;
      if (isChannelPointsChatEntry(g.settings)) how = 'участвуй за баллы канала';
      else {
        const keyword = getChatKeywordTrimmed(g.settings);
        how = isAnyMessageChatEntry(getChatEntryModeNormalized(g.settings), keyword)
          ? 'напиши в чат любое сообщение'
          : `напиши в чат ${keyword}`;
      }
      await this.sender.send(msg.channelId, `Идёт розыгрыш ${title}— ${how}`, msg.messageId);
      return;
    }
    if (this.botChat.hasPublicGiveaway(msg.channelId)) {
      await this.sender.send(msg.channelId, 'Идёт открытый розыгрыш — условия на странице канала на сайте', msg.messageId);
      return;
    }
    await this.sender.send(msg.channelId, 'Сейчас розыгрыша нет', msg.messageId);
  }

  private async list(msg: BotChatMessage, config: ChannelCommandConfig): Promise<void> {
    if (!(await this.takeCooldown(`chatcmd:cd:${msg.channelId}:list`, BUILTIN_CHANNEL_CD))) return;
    const names = [...config.commands.values()]
      .filter((c) => c.enabled && c.access === 'everyone')
      .map((c) => `!${c.name}`);
    const builtins = ['!watchtime', '!рег'];
    await this.sender.send(msg.channelId, `Команды: ${[...builtins, ...names].join(' ')}`, msg.messageId);
  }
}
