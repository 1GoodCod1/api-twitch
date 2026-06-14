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
  private recvEventsub = 0;
  private recvIrc = 0;
  private regEventsub = 0;
  private regIrc = 0;

  // Тоталы за всё время жизни процесса.
  private totalRecvEventsub = 0;
  private totalRecvIrc = 0;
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
  received(source: RegSource): void {
    if (source === 'irc') {
      this.recvIrc++;
      this.totalRecvIrc++;
    } else {
      this.recvEventsub++;
      this.totalRecvEventsub++;
    }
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
    const recv = this.recvEventsub + this.recvIrc;
    const reg = this.regEventsub + this.regIrc;
    if (recv === 0 && reg === 0) return; // тихо, когда розыгрышей нет

    const perSec = (n: number) => (n / (REPORT_MS / 1000)).toFixed(1);
    const totalRecv = this.totalRecvEventsub + this.totalRecvIrc;
    const totalReg = this.totalRegEventsub + this.totalRegIrc;
    this.logger.log(
      `pubg/10s: recv=${recv} (${perSec(recv)}/s) [eventsub=${this.recvEventsub} irc=${this.recvIrc}] ` +
        `reg=${reg} [eventsub=${this.regEventsub} irc=${this.regIrc}] | ` +
        `totals: recv=${totalRecv} [eventsub=${this.totalRecvEventsub} irc=${this.totalRecvIrc}] ` +
        `reg=${totalReg} [eventsub=${this.totalRegEventsub} irc=${this.totalRegIrc}]`,
    );

    this.recvEventsub = 0;
    this.recvIrc = 0;
    this.regEventsub = 0;
    this.regIrc = 0;
  }
}
