import { jest } from '@jest/globals';
import { ChatCommandRunnerService } from '../../src/chat-commands/chat-command-runner.service.js';
import type { BotChatMessage } from '../../src/bot-chat/bot-chat-eventsub.service.js';

type Cmd = {
  id: string;
  name: string;
  response: string;
  access: string;
  cooldownSec: number;
  userCooldownSec: number;
  enabled: boolean;
  uses: number;
};

function setup(commands: Cmd[] = [], opts: { watchtime?: boolean; streak?: boolean } = {}) {
  const sent: { channel: string; text: string; reply?: string }[] = [];
  const taken = new Set<string>();
  const redis = {
    getClient: () => ({
      set: async (key: string) => {
        if (taken.has(key)) return null;
        taken.add(key);
        return 'OK';
      },
    }),
  };
  const sender = {
    send: jest.fn(async (channel: string, text: string, reply?: string) => {
      sent.push({ channel, text, reply });
      return true;
    }),
  };
  const commandsSvc = {
    configForChannel: jest.fn(async () => ({
      streamerId: 's1',
      channelName: 'chan',
      botWatchtime: opts.watchtime ?? true,
      botStreak: opts.streak ?? true,
      commands: new Map(commands.map((c) => [c.name, c])),
    })),
    bumpUses: jest.fn(async () => 5),
    upsertByName: jest.fn(async () => ({ ok: true, message: 'Команда !дс добавлена' })),
    removeByName: jest.fn(async () => ({ ok: true, message: 'Команда !дс удалена' })),
    invalidateChannel: jest.fn(),
  };
  const channelBot = {
    viewerFacts: jest.fn(async () => ({ watchtimeMinutes: 125, currentStreak: 3, bestStreak: 5, messagesCount: 0 })),
  };
  const runtime = {
    getActiveGiveawayIdsForChannel: jest.fn(() => undefined as Set<string> | undefined),
    getGiveawayCached: jest.fn(async () => null),
  };
  const botChat = { registerCommandHandler: jest.fn(), hasPublicGiveaway: jest.fn(() => false) };
  const runner = new ChatCommandRunnerService(
    botChat as never,
    sender as never,
    commandsSvc as never,
    channelBot as never,
    runtime as never,
    redis as never,
  );
  return { runner, sent, commandsSvc, runtime };
}

const msg = (text: string, badges: Record<string, string> = {}, chatterId = 'u1'): BotChatMessage => ({
  channelId: 'c1',
  chatterId,
  chatterLogin: 'vasya',
  chatterName: 'Vasya',
  text,
  messageId: 'm1',
  badges,
});

const ds: Cmd = {
  id: 'k1',
  name: 'дс',
  response: '{user}, Discord: x. Вызовов {count}, привет {touser}',
  access: 'everyone',
  cooldownSec: 10,
  userCooldownSec: 0,
  enabled: true,
  uses: 4,
};

describe('ChatCommandRunnerService', () => {
  it('отвечает на свою команду с подстановками (регистр имени не важен)', async () => {
    const { runner, sent } = setup([ds]);
    await runner.handle(msg('!ДС @Petya'));
    expect(sent).toEqual([{ channel: 'c1', text: 'Vasya, Discord: x. Вызовов 5, привет Petya', reply: undefined }]);
  });

  it('пауза на команду: второй вызов молчит, модератор проходит', async () => {
    const { runner, sent } = setup([ds]);
    await runner.handle(msg('!дс'));
    await runner.handle(msg('!дс', {}, 'u2'));
    expect(sent).toHaveLength(1);
    await runner.handle(msg('!дс', { moderator: '1' }, 'u3'));
    expect(sent).toHaveLength(2);
  });

  it('уровень доступа и выключенная команда', async () => {
    const { runner, sent } = setup([
      { ...ds, name: 'саб', access: 'sub' },
      { ...ds, name: 'выкл', enabled: false },
    ]);
    await runner.handle(msg('!саб'));
    await runner.handle(msg('!выкл'));
    expect(sent).toHaveLength(0);
    await runner.handle(msg('!саб', { subscriber: '3' }));
    expect(sent).toHaveLength(1);
  });

  it('незнакомая команда и не-команда — тишина', async () => {
    const { runner, sent } = setup([ds]);
    await runner.handle(msg('!нет'));
    await runner.handle(msg('привет !дс'));
    expect(sent).toHaveLength(0);
  });

  it('!addcom только для модераторов', async () => {
    const { runner, sent, commandsSvc } = setup();
    await runner.handle(msg('!addcom !дс Наш дс'));
    expect(commandsSvc.upsertByName).not.toHaveBeenCalled();
    await runner.handle(msg('!addcom !дс Наш дс', { broadcaster: '1' }));
    expect(commandsSvc.upsertByName).toHaveBeenCalledWith('s1', '!дс', 'Наш дс', 'add');
    expect(sent.at(-1)?.text).toBe('Команда !дс добавлена');
    expect(commandsSvc.invalidateChannel).toHaveBeenCalledWith('c1');
  });

  it('!watchtime: время и серия, ответом на сообщение', async () => {
    const { runner, sent } = setup();
    await runner.handle(msg('!watchtime'));
    expect(sent[0]).toEqual({
      channel: 'c1',
      text: 'Vasya, ты смотришь канал 2 ч 5 мин, серия 3 эфиров подряд (рекорд 5)',
      reply: 'm1',
    });
  });

  it('!watchtime при выключенном подсчёте', async () => {
    const { runner, sent } = setup([], { watchtime: false, streak: false });
    await runner.handle(msg('!watchtime'));
    expect(sent[0].text).toBe('На этом канале время просмотра не считается');
  });

  it('!рег: розыгрыша нет / идёт с ключевым словом', async () => {
    const a = setup();
    await a.runner.handle(msg('!рег'));
    expect(a.sent[0].text).toBe('Сейчас розыгрыша нет');

    const b = setup();
    b.runtime.getActiveGiveawayIdsForChannel.mockReturnValue(new Set(['g1']));
    b.runtime.getGiveawayCached.mockResolvedValue({
      status: 'ACTIVE',
      title: 'Нож',
      settings: { entryMode: 'keyword', keyword: '+скин' },
    } as never);
    await b.runner.handle(msg('!рег'));
    expect(b.sent[0].text).toBe('Идёт розыгрыш «Нож» — напиши в чат +скин');
  });

  it('!команды: встроенные и общедоступные свои', async () => {
    const { runner, sent } = setup([ds, { ...ds, id: 'k2', name: 'модам', access: 'mod' }]);
    await runner.handle(msg('!команды'));
    expect(sent[0].text).toBe('Команды: !watchtime !рег !дс');
  });
});
