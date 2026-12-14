/**
 * «Баланс удачи» LUCK-BALANCE-V1 — мягкая замена кулдауну.
 *
 * Шанс никогда не обнуляется: кому недавно везло больше, чем полагалось по шансам, получает
 * меньше билетов; кто давно участвует и не выигрывает — немного больше. Влияние каждого
 * прошлого розыгрыша тает по прямой за окно (soft 7 дн, standard 14 дн, strict 30 дн).
 *
 * Всё считается только целыми числами — браузер и сервер получают одинаковый результат
 * до билета. Вес фиксируется в пуле (participantsHash) ДО раунда drand, поэтому
 * сам бросок не меняется и по-прежнему проверяем.
 *
 *   age     = целые часы от розыгрыша-события до момента фиксации пула
 *   decay   = (window − age) · 10^6 / window                       (ppm, 0 при age ≥ window)
 *   delta   = (выиграл ? 10^6 : 0) − шанс_ppm                        (шанс = победителей·вес/билеты)
 *   L       = Σ decay · delta / 10^9                                (тысячные доли «лишних побед»)
 *   L ≥ 0 → factor = 10^6 / (1000 + penalty · L / 1000)             (гипербола: 1 лишняя победа ×0.5)
 *   L < 0 → factor = 1000 + bonus · |L| / 1000                      (бонус за невезение)
 *   factor = clamp(factor, min, max)                                (тысячные доли)
 *   билеты = max(1, base · 100 · factor / 1000)
 */

export const LUCK_BALANCE_VERSION = 'LUCK-BALANCE-V1' as const;

export type LuckMode = 'off' | 'soft' | 'standard' | 'strict';

export const LUCK_MODES: readonly LuckMode[] = ['off', 'soft', 'standard', 'strict'];

export interface LuckBalanceConfig {
  version: typeof LUCK_BALANCE_VERSION;
  mode: Exclude<LuckMode, 'off'>;
  /** Окно памяти в часах: событие старше окна не влияет */
  windowHours: number;
  /** Сила штрафа, тысячные: 1000 — одна свежая лишняя победа делит шанс пополам */
  penaltyPermille: number;
  /** Сила бонуса, тысячные: 500 — «недобор» в одну победу даёт ×1.5 */
  bonusPermille: number;
  minPermille: number;
  maxPermille: number;
  /** Базовая доля: сколько билетов у зрителя с множителем ×1.000 */
  ticketUnit: number;
  /** Сколько последних событий хранится в разборе веса */
  maxEvents: number;
}

export const LUCK_PRESETS: Record<Exclude<LuckMode, 'off'>, LuckBalanceConfig> = {
  soft: {
    version: LUCK_BALANCE_VERSION,
    mode: 'soft',
    windowHours: 168,
    penaltyPermille: 500,
    bonusPermille: 250,
    minPermille: 300,
    maxPermille: 1250,
    ticketUnit: 100,
    maxEvents: 60,
  },
  standard: {
    version: LUCK_BALANCE_VERSION,
    mode: 'standard',
    windowHours: 336,
    penaltyPermille: 1000,
    bonusPermille: 500,
    minPermille: 150,
    maxPermille: 1500,
    ticketUnit: 100,
    maxEvents: 60,
  },
  strict: {
    version: LUCK_BALANCE_VERSION,
    mode: 'strict',
    windowHours: 720,
    penaltyPermille: 2000,
    bonusPermille: 500,
    minPermille: 100,
    maxPermille: 1500,
    ticketUnit: 100,
    maxEvents: 60,
  },
};

export function normalizeLuckMode(raw: unknown, fallback: LuckMode = 'off'): LuckMode {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim().toLowerCase();
  return (LUCK_MODES as readonly string[]).includes(v) ? (v as LuckMode) : fallback;
}

export function luckConfigFor(mode: LuckMode): LuckBalanceConfig | null {
  return mode === 'off' ? null : LUCK_PRESETS[mode];
}

/** Конфиг, сохранённый в сессии, — проверяем поля, чтобы битый JSON не ломал розыгрыш */
export function parseLuckConfig(raw: unknown): LuckBalanceConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== LUCK_BALANCE_VERSION) return null;
  const mode = normalizeLuckMode(r.mode);
  if (mode === 'off') return null;
  const int = (k: string) => (Number.isInteger(r[k]) ? (r[k] as number) : NaN);
  const cfg: LuckBalanceConfig = {
    version: LUCK_BALANCE_VERSION,
    mode,
    windowHours: int('windowHours'),
    penaltyPermille: int('penaltyPermille'),
    bonusPermille: int('bonusPermille'),
    minPermille: int('minPermille'),
    maxPermille: int('maxPermille'),
    ticketUnit: int('ticketUnit'),
    maxEvents: int('maxEvents'),
  };
  const ok =
    cfg.windowHours > 0 &&
    cfg.penaltyPermille >= 0 &&
    cfg.bonusPermille >= 0 &&
    cfg.minPermille > 0 &&
    cfg.maxPermille >= cfg.minPermille &&
    cfg.ticketUnit >= 1 &&
    cfg.maxEvents >= 1;
  return ok ? cfg : null;
}

/**
 * Прошлое участие зрителя на канале. Компактно — хранится в FairnessEntry.luckInputs.
 *   g — id розыгрыша (его сертификат открыт на /fairness/g),
 *   t — время розыгрыша (первого победного броска), unix-секунды,
 *   c — шанс зрителя в нём, ppm (0..10^6),
 *   w — 1, если выиграл.
 */
export interface LuckEvent {
  g: string;
  t: number;
  c: number;
  w: 0 | 1;
}

export interface LuckInputs {
  /** Момент фиксации пула, unix-секунды */
  asOf: number;
  events: LuckEvent[];
}

export interface LuckResult {
  scoreMilli: number;
  factorPermille: number;
  weight: number;
  wins: number;
  expectedMilli: number;
}

const PPM = 1_000_000;

/** Целочисленное деление с округлением к нулю, без float-хвостов */
function idiv(a: number, b: number): number {
  return (a - (a % b)) / b;
}

export function decayPpm(ageHours: number, windowHours: number): number {
  if (ageHours >= windowHours) return 0;
  const age = Math.max(0, ageHours);
  return idiv((windowHours - age) * PPM, windowHours);
}

export function computeLuck(
  inputs: LuckInputs,
  baseWeight: number,
  cfg: LuckBalanceConfig,
): LuckResult {
  let sum = 0;
  let wins = 0;
  let expected = 0;
  for (const e of inputs.events) {
    const ageHours = idiv(Math.max(0, inputs.asOf - e.t), 3600);
    const d = decayPpm(ageHours, cfg.windowHours);
    if (d === 0) continue;
    const c = Math.min(PPM, Math.max(0, Math.floor(e.c)));
    const delta = (e.w === 1 ? PPM : 0) - c;
    sum += d * delta;
    if (e.w === 1) wins += 1;
    expected += c;
  }
  const scoreMilli = idiv(sum, 1_000_000_000);

  let factor: number;
  if (scoreMilli >= 0) {
    factor = idiv(PPM, 1000 + idiv(cfg.penaltyPermille * scoreMilli, 1000));
  } else {
    factor = 1000 + idiv(cfg.bonusPermille * -scoreMilli, 1000);
  }
  factor = Math.min(cfg.maxPermille, Math.max(cfg.minPermille, factor));

  const base = Math.max(1, Math.floor(baseWeight) || 1);
  const weight = Math.max(1, idiv(base * cfg.ticketUnit * factor, 1000));
  return { scoreMilli, factorPermille: factor, weight, wins, expectedMilli: idiv(expected, 1000) };
}

/** Шанс зрителя в прошлом розыгрыше, ppm: победителей × вес / все билеты */
export function chancePpm(winners: number, weight: number, totalTickets: number): number {
  if (totalTickets < 1 || winners < 1 || weight < 1) return 0;
  return Math.min(PPM, Math.floor((winners * weight * PPM) / totalTickets));
}

/**
 * Точное распределение числа побед при шансах p_i в отдельных розыгрышах (Пуассон-биномиальное).
 * Возвращает вероятности 0, 1, …, cap−1 побед и последним элементом — «cap и больше».
 */
export function winsDistribution(chances: readonly number[], cap: number): number[] {
  const k = Math.max(1, Math.floor(cap));
  const dp = new Array<number>(k + 1).fill(0);
  dp[0] = 1;
  for (const raw of chances) {
    const p = Math.min(1, Math.max(0, raw));
    dp[k] += dp[k - 1] * p;
    for (let j = k - 1; j >= 1; j--) dp[j] = dp[j] * (1 - p) + dp[j - 1] * p;
    dp[0] *= 1 - p;
  }
  return dp;
}

/** P(побед ≥ k) при шансах p_i — насколько «неслучайна» серия */
export function winsTail(chances: readonly number[], k: number): number {
  if (k <= 0) return 1;
  return Math.min(1, Math.max(0, winsDistribution(chances, k)[k]));
}

/** P(X ≥ k) для пуассоновской X со средним λ — насколько «неслучайна» серия побед */
export function poissonTail(k: number, lambda: number): number {
  if (k <= 0) return 1;
  if (lambda <= 0) return 0;
  // Хвост суммируем напрямую от k — без потери точности на 1 − cdf при редких сериях
  let term = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) term *= lambda / i;
  let tail = 0;
  for (let i = k; i < k + 400; i++) {
    tail += term;
    term *= lambda / (i + 1);
    if (term < tail * 1e-15) break;
  }
  return Math.max(0, Math.min(1, tail));
}
