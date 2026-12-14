import { parseSteamTradeUrl } from '../../src/common/steam-trade-url.js';

describe('parseSteamTradeUrl', () => {
  const norm = (partner: string, token: string) =>
    `https://steamcommunity.com/tradeoffer/new/?partner=${partner}&token=${token}`;

  it('принимает обычную ссылку и нормализует её', () => {
    expect(
      parseSteamTradeUrl(
        'https://steamcommunity.com/tradeoffer/new/?partner=123456789&token=AbCd1234',
      ),
    ).toEqual({
      url: norm('123456789', 'AbCd1234'),
      partner: '123456789',
    });
  });

  it('терпит пробелы, www, http, обратный порядок параметров и хвост', () => {
    expect(
      parseSteamTradeUrl(
        '  http://www.steamcommunity.com/tradeoffer/new?token=Ab_d-234&partner=42&x=1  ',
      ),
    ).toEqual({
      url: norm('42', 'Ab_d-234'),
      partner: '42',
    });
    expect(
      parseSteamTradeUrl('https://steamcommunity.com/tradeoffer/new/?partner=42&token=AbCd123-')
        ?.partner,
    ).toBe('42');
  });

  it('отклоняет чужие домены, кривые токены и мусор', () => {
    const bad = [
      'https://steamcommunity.com.evil.ru/tradeoffer/new/?partner=1&token=AbCd1234',
      'https://evil.ru/?u=https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCd1234',
      'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCd123',
      'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCd12345',
      'https://steamcommunity.com/tradeoffer/new/?partner=0&token=AbCd1234',
      'https://steamcommunity.com/tradeoffer/new/?xpartner=1&token=AbCd1234',
      'https://steamcommunity.com/tradeoffer/new/?partner=1',
      'https://steamcommunity.com/tradeoffer/new/?partner=1&token=AbCd1234 <script>',
      'steamcommunity.com/tradeoffer/new/?partner=1&token=AbCd1234',
      '',
      null,
      42,
    ];
    for (const value of bad) expect(parseSteamTradeUrl(value)).toBeNull();
  });
});
