/**
 * Ссылка на обмен Steam: https://steamcommunity.com/tradeoffer/new/?partner=123&token=AbCd1234
 * partner — 32-битный Steam ID аккаунта, token — 8 символов.
 */
const TRADE_URL_RE =
  /^https?:\/\/(?:www\.)?steamcommunity\.com\/tradeoffer\/new\/?\?(?=(?:[^#]*&)?partner=(\d{1,10})(?:[&#]|$))(?=(?:[^#]*&)?token=([A-Za-z0-9_-]{8})(?:[&#]|$))[^\s]*$/;

export interface ParsedTradeUrl {
  /** Нормализованная ссылка */
  url: string;
  /** Steam ID32 — по нему ловим один Steam-аккаунт на разных Twitch */
  partner: string;
}

export function parseSteamTradeUrl(raw: unknown): ParsedTradeUrl | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length > 200) return null;
  const m = value.match(TRADE_URL_RE);
  if (!m) return null;
  const partner = m[1];
  const token = m[2];
  if (!partner || !token || Number(partner) <= 0) return null;
  return {
    url: `https://steamcommunity.com/tradeoffer/new/?partner=${partner}&token=${token}`,
    partner,
  };
}

/** Steam ID64 из 32-битного partner */
export function steamId64FromPartner(partner: string): string {
  return (BigInt(partner) + 76561197960265728n).toString();
}

/**
 * Безопасный вид ссылки для экрана: её могут увидеть на стриме, поэтому токен
 * не показываем никогда, а от Steam ID — только последние цифры.
 */
export function maskTradeUrl(raw: string | null | undefined): string | null {
  const parsed = parseSteamTradeUrl(raw);
  if (!parsed) return null;
  return `Steam ···${parsed.partner.slice(-4)}`;
}
