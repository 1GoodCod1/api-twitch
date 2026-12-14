/** Правила и шаблоны команд чата: одна копия для API и для бота. */

export const COMMAND_ACCESS = ['everyone', 'sub', 'vip', 'mod'] as const;
export type CommandAccess = (typeof COMMAND_ACCESS)[number];

/** Сколько своих команд может быть у канала */
export const MAX_COMMANDS = 100;
/** Длина текста ответа (подстановки добавят ещё, итог режется до 500 — лимита Twitch) */
export const RESPONSE_MAX = 400;
export const COOLDOWN_MAX_SEC = 3600;
/** Меньше паузы на команду не бывает: защита чата от флуда ботом */
export const COOLDOWN_MIN_SEC = 3;

/** Имя: буквы (в т.ч. русские), цифры, «_», до 25 символов, без «!» */
const NAME_RE = /^[\p{L}\p{N}_]{1,25}$/u;

/** Встроенные команды бота и служебные слова — своими командами их занять нельзя */
export const BUILTIN_NAMES = {
  watchtime: ['watchtime', 'вотчтайм'],
  reg: ['рег', 'reg'],
  list: ['команды', 'commands'],
  add: ['addcom'],
  edit: ['editcom'],
  del: ['delcom'],
} as const;

/** «!тг @ник» привязывает Telegram зрителя (rules-engine) — тоже занято */
const RESERVED = new Set<string>([...Object.values(BUILTIN_NAMES).flat(), 'тг', 'tg']);

export function normalizeCommandName(raw: string): string {
  return raw.trim().replace(/^!+/, '').toLowerCase();
}

/** null — имя годится, иначе текст ошибки для стримера */
export function commandNameError(name: string): string | null {
  if (!NAME_RE.test(name)) return 'Имя команды: буквы, цифры или «_», до 25 символов, без пробелов';
  if (RESERVED.has(name)) return `!${name} — встроенная команда бота, выбери другое имя`;
  return null;
}

export function responseError(response: string): string | null {
  const text = response.trim();
  if (!text) return 'Ответ не может быть пустым';
  if (text.length > RESPONSE_MAX) return `Ответ длиннее ${RESPONSE_MAX} символов`;
  return null;
}

export function clampCooldown(value: unknown, fallback: number, min = 0): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(COOLDOWN_MAX_SEC, Math.max(min, n));
}

export function isCommandAccess(value: unknown): value is CommandAccess {
  return typeof value === 'string' && (COMMAND_ACCESS as readonly string[]).includes(value);
}

/** Уровень зрителя по значкам Twitch */
export function viewerLevel(badges: Record<string, string>): {
  mod: boolean;
  vip: boolean;
  sub: boolean;
} {
  const mod = 'broadcaster' in badges || 'moderator' in badges;
  const vip = mod || 'vip' in badges;
  const sub = vip || 'subscriber' in badges || 'founder' in badges;
  return { mod, vip, sub };
}

export function canUse(access: string, badges: Record<string, string>): boolean {
  const lvl = viewerLevel(badges);
  if (access === 'mod') return lvl.mod;
  if (access === 'vip') return lvl.vip;
  if (access === 'sub') return lvl.sub;
  return true;
}

export interface RenderContext {
  user: string;
  /** Первое слово после команды (без «@»); если нет — сам зритель */
  touser: string;
  count: number;
  channel: string;
}

/**
 * Подстановки: {user} {touser} {count} {channel} {random 1-100}.
 * Ответ не может начинаться с «/» или «.» — это служебные команды чата.
 */
export function renderResponse(template: string, ctx: RenderContext): string {
  const out = template.replace(
    /\{\s*(user|touser|count|channel)\s*\}|\{\s*random\s+(-?\d{1,9})\s*-\s*(-?\d{1,9})\s*\}/gi,
    (_m, key: string | undefined, a: string | undefined, b: string | undefined) => {
      if (key) {
        const k = key.toLowerCase() as keyof RenderContext;
        return String(ctx[k]);
      }
      const lo = Math.min(Number(a), Number(b));
      const hi = Math.max(Number(a), Number(b));
      return String(lo + Math.floor(Math.random() * (hi - lo + 1)));
    },
  );
  return out.replace(/^[\s/.]+/, '');
}

/** Готовые шаблоны для кнопок «быстро добавить» в кабинете */
export const COMMAND_PRESETS = [
  { name: 'дс', response: 'Наш Discord: discord.gg/…', access: 'everyone' },
  { name: 'тгк', response: 'Телеграм-канал: t.me/…', access: 'everyone' },
  { name: 'инст', response: 'Инстаграм: instagram.com/…', access: 'everyone' },
  { name: 'кф', response: '{user}, сегодня тебе везёт на {random 1-100}%', access: 'everyone' },
  { name: 'обнять', response: '{user} обнимает {touser}', access: 'everyone' },
  { name: 'правила', response: 'Не спамь, не оскорбляй, не рекламируй. Модераторы банят без предупреждения.', access: 'everyone' },
] as const;
