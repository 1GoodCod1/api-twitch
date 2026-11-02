import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

type Src = 'eventsub' | 'irc';

@Injectable()
export class PromService {
  readonly registry = new Registry();

  // ── Публичные розыгрыши: воронка по источнику ──────────────────────────────
  private readonly received: Counter<'source'>;
  private readonly registered: Counter<'source'>;

  // ── Здоровье читателей (детектор гэпов) ────────────────────────────────────
  private readonly eventsubReconnects: Counter<string>;
  private readonly ircReconnects: Counter<string>;
  private readonly eventsubSubs: Gauge<string>;
  private readonly ircChannels: Gauge<string>;
  private readonly botActive: Gauge<string>;

  // ── Сторона зрителей (WebSocket-фанаут) ────────────────────────────────────
  private readonly wsClients: Gauge<string>;
  private readonly wsEmitted: Counter<string>;

  // ── Контекст нагрузки публичных розыгрышей ─────────────────────────────────
  private readonly activeGiveaways: Gauge<string>;
  private readonly activeChannels: Gauge<string>;
  private readonly participants: Gauge<string>;

  // ── Redis: эвикция и память (тихая потеря участников при allkeys-lru) ───────
  private readonly redisEvicted: Gauge<string>;
  private readonly redisUsedMemory: Gauge<string>;
  private readonly redisMaxMemory: Gauge<string>;

  // ── HTTP API (rate / латентность / статусы по роуту) ───────────────────────
  private readonly httpRequests: Counter<'method' | 'route' | 'status'>;
  private readonly httpDuration: Histogram<'method' | 'route' | 'status'>;

  // ── Декомпозиция воронки публичных розыгрышей ──────────────────────────────
  private readonly pubgMatched: Counter<'source'>;
  private readonly pubgDuplicates: Counter<'source'>;
  private readonly pubgRegisterDuration: Histogram<'source'>;
  private readonly pubgDraws: Counter<string>;
  private readonly pubgWinners: Counter<string>;
  private readonly pubgGiveawayEndedMessages: Counter<'channel'>;
  private readonly pubgGiveawayEndedDuplicates: Counter<'channel'>;

  constructor() {
    this.registry.setDefaultLabels({ app: 'twitch-api' });
    collectDefaultMetrics({ register: this.registry, eventLoopMonitoringPrecision: 10 });

    const reg = [this.registry];
    this.received = new Counter({
      name: 'pubg_messages_received_total',
      help: 'Сообщения публичных розыгрышей, дошедшие до пути регистрации, по читателю',
      labelNames: ['source'],
      registers: reg,
    });
    this.registered = new Counter({
      name: 'pubg_registrations_total',
      help: 'Уникальные регистрации публичных розыгрышей, зачтённые читателю-победителю гонки',
      labelNames: ['source'],
      registers: reg,
    });

    this.eventsubReconnects = new Counter({
      name: 'eventsub_reconnects_total',
      help: 'Разрывы WS-соединения EventSub-бота (каждый = потенциальный гэп доставки)',
      registers: reg,
    });
    this.ircReconnects = new Counter({
      name: 'irc_reconnects_total',
      help: 'Разрывы IRC-соединения (непреднамеренные disconnect)',
      registers: reg,
    });
    this.eventsubSubs = new Gauge({
      name: 'eventsub_subscriptions',
      help: 'Активных EventSub-подписок channel.chat.message',
      registers: reg,
    });
    this.ircChannels = new Gauge({
      name: 'irc_joined_channels',
      help: 'Каналов, в которые зашёл IRC-читатель',
      registers: reg,
    });
    this.botActive = new Gauge({
      name: 'bot_active',
      help: 'EventSub-бот авторизован и listener поднят (1/0)',
      registers: reg,
    });

    this.wsClients = new Gauge({
      name: 'pubg_ws_clients',
      help: 'Подключённых сокетов к /public-giveaways (зрители/стримеры)',
      registers: reg,
    });
    this.wsEmitted = new Counter({
      name: 'pubg_ws_emitted_total',
      help: 'Realtime-эмитов в комнаты розыгрышей (батчи участников/события)',
      registers: reg,
    });

    this.activeGiveaways = new Gauge({
      name: 'pubg_active_giveaways',
      help: 'Активных публичных розыгрышей прямо сейчас (на этом инстансе)',
      registers: reg,
    });
    this.activeChannels = new Gauge({
      name: 'pubg_active_channels',
      help: 'Каналов с активными публичными розыгрышами (один гигант vs много)',
      registers: reg,
    });
    this.participants = new Gauge({
      name: 'pubg_participants',
      help: 'Участников в активных розыгрышах сейчас (сумма SCARD); падает в 0 при стопе',
      registers: reg,
    });

    this.redisEvicted = new Gauge({
      name: 'redis_evicted_keys',
      help: 'Кумулятивно вытеснено ключей Redis (allkeys-lru): рост = возможна потеря участников',
      registers: reg,
    });
    this.redisUsedMemory = new Gauge({
      name: 'redis_used_memory_bytes',
      help: 'Redis used_memory',
      registers: reg,
    });
    this.redisMaxMemory = new Gauge({
      name: 'redis_maxmemory_bytes',
      help: 'Redis maxmemory (0 = без лимита)',
      registers: reg,
    });

    this.httpRequests = new Counter({
      name: 'http_requests_total',
      help: 'HTTP-запросы по методу/роуту/статусу (роут — паттерн, не URL, чтобы не плодить кардинальность)',
      labelNames: ['method', 'route', 'status'],
      registers: reg,
    });
    this.httpDuration = new Histogram({
      name: 'http_request_duration_seconds',
      help: 'Латентность HTTP-запросов',
      labelNames: ['method', 'route', 'status'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: reg,
    });

    this.pubgMatched = new Counter({
      name: 'pubg_messages_matched_total',
      help: 'Сообщения, совпавшие с ключом (прошли проверку, до дедупа), по читателю',
      labelNames: ['source'],
      registers: reg,
    });
    this.pubgDuplicates = new Counter({
      name: 'pubg_duplicates_total',
      help: 'Дубли: повтор от уже зареганного (локальный кэш) или проигрыш гонки в Redis',
      labelNames: ['source'],
      registers: reg,
    });
    this.pubgRegisterDuration = new Histogram({
      name: 'pubg_register_duration_seconds',
      help: 'Латентность атомарной Lua-регистрации (Redis round-trip)',
      labelNames: ['source'],
      buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25],
      registers: reg,
    });
    this.pubgDraws = new Counter({
      name: 'pubg_draws_total',
      help: 'Выполнено розыгрышей (draw)',
      registers: reg,
    });
    this.pubgWinners = new Counter({
      name: 'pubg_winners_total',
      help: 'Выбрано победителей суммарно',
      registers: reg,
    });
    this.pubgGiveawayEndedMessages = new Counter({
      name: 'pubg_giveaway_ended_messages_total',
      help: 'Итоговое количество сообщений при завершении розыгрыша',
      labelNames: ['channel'],
      registers: reg,
    });
    this.pubgGiveawayEndedDuplicates = new Counter({
      name: 'pubg_giveaway_ended_duplicates_total',
      help: 'Итоговое количество дубликатов при завершении розыгрыша',
      labelNames: ['channel'],
      registers: reg,
    });
  }

  incReceived(source: Src): void {
    this.received.inc({ source });
  }
  incRegistered(source: Src): void {
    this.registered.inc({ source });
  }
  incMatched(source: Src): void {
    this.pubgMatched.inc({ source });
  }
  incDuplicate(source: Src): void {
    this.pubgDuplicates.inc({ source });
  }
  observeRegisterDuration(source: Src, seconds: number): void {
    this.pubgRegisterDuration.observe({ source }, seconds);
  }
  incDraw(): void {
    this.pubgDraws.inc();
  }
  incWinners(n = 1): void {
    this.pubgWinners.inc(n);
  }

  observeGiveawayEndStats(channel: string, messages: number, duplicates: number): void {
    if (messages > 0) this.pubgGiveawayEndedMessages.inc({ channel }, messages);
    if (duplicates > 0) this.pubgGiveawayEndedDuplicates.inc({ channel }, duplicates);
  }

  observeHttp(method: string, route: string, status: number, durationSec: number): void {
    const labels = { method, route, status: String(status) };
    this.httpRequests.inc(labels);
    this.httpDuration.observe(labels, durationSec);
  }

  incEventsubReconnect(): void {
    this.eventsubReconnects.inc();
  }
  incIrcReconnect(): void {
    this.ircReconnects.inc();
  }
  setEventsubSubscriptions(n: number): void {
    this.eventsubSubs.set(n);
  }
  setIrcJoinedChannels(n: number): void {
    this.ircChannels.set(n);
  }
  setBotActive(active: boolean): void {
    this.botActive.set(active ? 1 : 0);
  }

  wsConnect(): void {
    this.wsClients.inc();
  }
  wsDisconnect(): void {
    this.wsClients.dec();
  }
  incWsEmitted(n = 1): void {
    this.wsEmitted.inc(n);
  }

  setActiveGiveaways(n: number): void {
    this.activeGiveaways.set(n);
  }
  setActiveChannels(n: number): void {
    this.activeChannels.set(n);
  }
  setParticipants(n: number): void {
    this.participants.set(n);
  }

  setRedisStats(usedMemory: number, maxMemory: number, evictedKeys: number): void {
    this.redisUsedMemory.set(usedMemory);
    this.redisMaxMemory.set(maxMemory);
    this.redisEvicted.set(evictedKeys);
  }

  get contentType(): string {
    return this.registry.contentType;
  }
  render(): Promise<string> {
    return this.registry.metrics();
  }
}
