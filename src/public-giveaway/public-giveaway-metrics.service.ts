import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';

/** Кто первым зарегистрировал участника: EventSub-бот или анонимный IRC. */
export type RegSource = 'eventsub' | 'irc';

const REPORT_MS = 10_000;

/**
 * Само-измеряющиеся метрики публичных розыгрышей.
 *
 * Главный вопрос, на который отвечает лог: даёт ли параллельный IRC что-то поверх
 * EventSub? Дедуп общий → юзера регистрирует тот читатель, кто увидел сообщение
 * ПЕРВЫМ. Значит `reg[irc]` = ровно те участники, кого EventSub потерял в гэпе, а IRC
 * успел поймать. Если `irc ≈ 0` за весь розыгрыш — гэпов нет, IRC можно откатить.
 *
 * `recv` (сколько сообщений дошло до пути регистрации) показывает форму нагрузки:
 * проседания почти в ноль в середине розыгрыша = разрывы доставки, ровная кривая =
 * естественный спад участия (потолок чата).
 */
@Injectable()
export class PublicGiveawayMetricsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PublicGiveawayMetricsService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  // Окно (сбрасывается каждые REPORT_MS).
  private recv = 0;
  private regEventsub = 0;
  private regIrc = 0;

  // Тоталы за всё время жизни процесса.
  private totalRecv = 0;
  private totalRegEventsub = 0;
  private totalRegIrc = 0;

  onModuleInit(): void {
    this.timer = setInterval(() => this.report(), REPORT_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Сообщение дошло до пути регистрации (есть активный розыгрыш на канале). */
  received(): void {
    this.recv++;
    this.totalRecv++;
  }

  /** Новая (не дубль) регистрация — этот источник увидел юзера первым. */
  registered(source: RegSource): void {
    if (source === 'irc') {
      this.regIrc++;
      this.totalRegIrc++;
    } else {
      this.regEventsub++;
      this.totalRegEventsub++;
    }
  }

  private report(): void {
    const reg = this.regEventsub + this.regIrc;
    if (this.recv === 0 && reg === 0) return; // тихо, когда розыгрышей нет

    const perSec = (n: number) => (n / (REPORT_MS / 1000)).toFixed(1);
    const totalReg = this.totalRegEventsub + this.totalRegIrc;
    this.logger.log(
      `pubg/10s: recv=${this.recv} (${perSec(this.recv)}/s) ` +
        `reg=${reg} [eventsub=${this.regEventsub} irc=${this.regIrc}] | ` +
        `totals: recv=${this.totalRecv} reg=${totalReg} ` +
        `[eventsub=${this.totalRegEventsub} irc=${this.totalRegIrc}]`,
    );

    this.recv = 0;
    this.regEventsub = 0;
    this.regIrc = 0;
  }
}
