import {
  canUse,
  clampCooldown,
  commandNameError,
  normalizeCommandName,
  renderResponse,
  responseError,
  viewerLevel,
} from '../../src/chat-commands/chat-commands.rules.js';

const ctx = { user: 'Vasya', touser: 'Petya', count: 7, channel: 'streamer' };

describe('chat commands: имя', () => {
  it('убирает «!» и приводит к нижнему регистру', () => {
    expect(normalizeCommandName('  !!ДС ')).toBe('дс');
  });
  it('пускает русские буквы, цифры и _', () => {
    expect(commandNameError('дс')).toBeNull();
    expect(commandNameError('discord_2')).toBeNull();
  });
  it('не пускает пробелы, символы и длинные имена', () => {
    expect(commandNameError('два слова')).not.toBeNull();
    expect(commandNameError('a-b')).not.toBeNull();
    expect(commandNameError('x'.repeat(26))).not.toBeNull();
    expect(commandNameError('')).not.toBeNull();
  });
  it('встроенные и служебные имена заняты', () => {
    for (const n of ['watchtime', 'рег', 'команды', 'addcom', 'editcom', 'delcom', 'тг', 'tg']) {
      expect(commandNameError(n)).not.toBeNull();
    }
  });
});

describe('chat commands: ответ', () => {
  it('пустой и слишком длинный ответ — ошибка', () => {
    expect(responseError('   ')).not.toBeNull();
    expect(responseError('x'.repeat(401))).not.toBeNull();
    expect(responseError('Наш Discord')).toBeNull();
  });

  it('подстановки {user} {touser} {count} {channel}', () => {
    expect(renderResponse('{user} обнимает {touser}, раз №{count} на {channel}', ctx)).toBe(
      'Vasya обнимает Petya, раз №7 на streamer',
    );
    expect(renderResponse('{ USER }', ctx)).toBe('Vasya');
  });

  it('{random a-b} в пределах и при обратном порядке', () => {
    for (let i = 0; i < 200; i++) {
      const n = Number(renderResponse('{random 1-100}', ctx));
      expect(n).toBeGreaterThanOrEqual(1);
      expect(n).toBeLessThanOrEqual(100);
      const m = Number(renderResponse('{random 10-5}', ctx));
      expect(m).toBeGreaterThanOrEqual(5);
      expect(m).toBeLessThanOrEqual(10);
    }
  });

  it('ответ не начинается со служебной команды чата', () => {
    expect(renderResponse('/ban kto-to', ctx)).toBe('ban kto-to');
    expect(renderResponse('{touser}', { ...ctx, touser: '/timeout x 600' })).toBe('timeout x 600');
    expect(renderResponse('.me hi', ctx)).toBe('me hi');
  });

  it('незнакомые скобки не трогает', () => {
    expect(renderResponse('{foo} {random x-y}', ctx)).toBe('{foo} {random x-y}');
  });
});

describe('chat commands: доступ', () => {
  it('уровни по значкам', () => {
    expect(viewerLevel({})).toEqual({ mod: false, vip: false, sub: false });
    expect(viewerLevel({ subscriber: '12' }).sub).toBe(true);
    expect(viewerLevel({ vip: '1' })).toEqual({ mod: false, vip: true, sub: true });
    expect(viewerLevel({ broadcaster: '1' })).toEqual({ mod: true, vip: true, sub: true });
  });

  it('canUse по уровню команды', () => {
    expect(canUse('everyone', {})).toBe(true);
    expect(canUse('sub', {})).toBe(false);
    expect(canUse('sub', { founder: '0' })).toBe(true);
    expect(canUse('vip', { subscriber: '1' })).toBe(false);
    expect(canUse('mod', { vip: '1' })).toBe(false);
    expect(canUse('mod', { moderator: '1' })).toBe(true);
  });
});

describe('chat commands: паузы', () => {
  it('зажимает в пределы и округляет', () => {
    expect(clampCooldown(1, 10, 3)).toBe(3);
    expect(clampCooldown(99999, 10)).toBe(3600);
    expect(clampCooldown('x', 10)).toBe(10);
    expect(clampCooldown(4.6, 10)).toBe(5);
  });
});
