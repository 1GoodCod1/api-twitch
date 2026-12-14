import {
  LUCK_PRESETS,
  chancePpm,
  computeLuck,
  decayPpm,
  normalizeLuckMode,
  parseLuckConfig,
  poissonTail,
  winsDistribution,
  winsTail,
  type LuckEvent,
} from '../../src/fairness/luck-balance.util.js';

const H = 3600;
const NOW = 1_800_000_000;
const std = LUCK_PRESETS.standard;

const ev = (hoursAgo: number, chance: number, won: boolean, g = `g${hoursAgo}`): LuckEvent => ({
  g,
  t: NOW - hoursAgo * H,
  c: Math.round(chance * 1_000_000),
  w: won ? 1 : 0,
});

describe('LUCK-BALANCE-V1', () => {
  it('новый зритель получает ровно базовую долю', () => {
    const r = computeLuck({ asOf: NOW, events: [] }, 1, std);
    expect(r.factorPermille).toBe(1000);
    expect(r.weight).toBe(100);
  });

  it('победа вчера среди 50 человек — примерно половина билетов', () => {
    const r = computeLuck({ asOf: NOW, events: [ev(24, 0.02, true)] }, 1, std);
    expect(r.scoreMilli).toBe(909);
    expect(r.factorPermille).toBe(523);
    expect(r.weight).toBe(52);
  });

  it('две победы за 3 дня — около трети', () => {
    const r = computeLuck({ asOf: NOW, events: [ev(24, 0.02, true), ev(72, 0.02, true)] }, 1, std);
    expect(r.weight).toBeGreaterThanOrEqual(33);
    expect(r.weight).toBeLessThanOrEqual(38);
  });

  it('влияние тает по прямой и пропадает за окном', () => {
    expect(decayPpm(0, 336)).toBe(1_000_000);
    expect(decayPpm(168, 336)).toBe(500_000);
    expect(decayPpm(336, 336)).toBe(0);
    const old = computeLuck({ asOf: NOW, events: [ev(400, 0.5, true)] }, 1, std);
    expect(old.weight).toBe(100);
  });

  it('долгое невезение даёт бонус, но не выше потолка', () => {
    const many = Array.from({ length: 60 }, (_, i) => ev(i * 5 + 1, 0.05, false, `x${i}`));
    const r = computeLuck({ asOf: NOW, events: many }, 1, std);
    expect(r.factorPermille).toBeGreaterThan(1000);
    expect(r.factorPermille).toBeLessThanOrEqual(std.maxPermille);
  });

  it('шанс никогда не падает до нуля', () => {
    const streak = Array.from({ length: 20 }, (_, i) => ev(i + 1, 0.01, true, `w${i}`));
    const r = computeLuck({ asOf: NOW, events: streak }, 1, std);
    expect(r.factorPermille).toBe(std.minPermille);
    expect(r.weight).toBe(15);
  });

  it('баллы канала тоже проходят через множитель', () => {
    const r = computeLuck({ asOf: NOW, events: [ev(24, 0.02, true)] }, 40, std);
    expect(r.weight).toBe(Math.floor((40 * 100 * 523) / 1000));
  });

  it('результат детерминирован и не зависит от порядка событий', () => {
    const events = [ev(10, 0.1, true), ev(50, 0.3, false), ev(200, 0.05, true)];
    const a = computeLuck({ asOf: NOW, events }, 3, std);
    const b = computeLuck({ asOf: NOW, events: [...events].reverse() }, 3, std);
    expect(a).toEqual(b);
  });

  it('шанс прошлого розыгрыша и разбор конфига', () => {
    expect(chancePpm(1, 1, 50)).toBe(20_000);
    expect(chancePpm(3, 100, 200)).toBe(1_000_000);
    expect(normalizeLuckMode('STRICT')).toBe('strict');
    expect(normalizeLuckMode('weird', 'standard')).toBe('standard');
    expect(parseLuckConfig({ ...std })).toEqual(std);
    expect(parseLuckConfig({ version: 'LUCK-BALANCE-V1', mode: 'off' })).toBeNull();
  });

  it('хвост Пуассона', () => {
    expect(poissonTail(0, 1)).toBe(1);
    expect(poissonTail(1, 1)).toBeCloseTo(1 - Math.exp(-1), 10);
    expect(poissonTail(5, 0.6)).toBeCloseTo(0.000394, 5);
  });

  it('точное распределение побед по шансам', () => {
    // Единственный участник выигрывает всегда — серия из 6 побед совсем не аномалия
    expect(winsTail([1, 1, 1, 1, 1, 1], 6)).toBeCloseTo(1, 12);
    expect(winsTail([0.5, 0.5], 2)).toBeCloseTo(0.25, 12);
    const d = winsDistribution([0.5, 0.5, 0.5], 2);
    expect(d[0]).toBeCloseTo(0.125, 12);
    expect(d[1]).toBeCloseTo(0.375, 12);
    expect(d[2]).toBeCloseTo(0.5, 12);
    expect(winsTail(Array(30).fill(0.02), 5)).toBeLessThan(0.002);
  });
});
