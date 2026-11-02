import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { PromService } from '../metrics/prom.service.js';

/** Кто первым зарегистрировал участника. */
export type RegSource = 'eventsub' | 'irc';

const REPORT_MS = 10_000;
/** Полный поток строк метрик в лог (для активного наблюдения / теста на 75k). По умолчанию — тишина. */
const VERBOSE = process.env.PUBG_METRICS_VERBOSE === '1';
/** p99 лага event-loop выше порога (мс) = подозрение на насыщение потока → пишем warn даже без VERBOSE. */
const LOOP_WARN_MS = 50;

@Injectable()
export class PublicGiveawayMetricsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PublicGiveawayMetricsService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly loopDelay: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });

  private recvEventsub = 0;
  private regEventsub = 0;

  private totalRecvEventsub = 0;
  private totalRegEventsub = 0;

  constructor(private readonly prom: PromService) {}

  onModuleInit(): void {
    this.loopDelay.enable();
    this.timer = setInterval(() => this.report(), REPORT_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.loopDelay.disable();
  }

  received(source: RegSource): void {
    this.prom.incReceived(source);
    this.recvEventsub++;
    this.totalRecvEventsub++;
  }

  registered(source: RegSource): void {
    this.prom.incRegistered(source);
    this.regEventsub++;
    this.totalRegEventsub++;
  }

  private report(): void {
    const recv = this.recvEventsub;
    const reg = this.regEventsub;

    const p50 = this.loopDelay.percentile(50) / 1e6; // нс → мс
    const p99 = this.loopDelay.percentile(99) / 1e6;
    const max = this.loopDelay.max / 1e6;
    this.loopDelay.reset();

    this.recvEventsub = 0;
    this.regEventsub = 0;

    if (recv === 0 && reg === 0) return;

    const saturated = p99 > LOOP_WARN_MS;
    if (!VERBOSE && !saturated) return;

    const f = (v: number) => v.toFixed(1);
    const perSec = (n: number) => (n / (REPORT_MS / 1000)).toFixed(1);
    const line =
      `pubg/10s: recv=${recv} (${perSec(recv)}/s) ` +
      `reg=${reg} ` +
      `loop(ms) p50=${f(p50)} p99=${f(p99)} max=${f(max)} | ` +
      `[since_start: msgs=${this.totalRecvEventsub} reg=${this.totalRegEventsub}]`;

    if (saturated) this.logger.warn(line);
    else this.logger.log(line);
  }
}
