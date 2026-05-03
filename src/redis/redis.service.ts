import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis, type RedisOptions } from 'ioredis';
import { LuaScriptLoader, getLuaScriptLoader } from './lua-script-loader.js';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis;
  private subscriber: Redis;
  private publisher: Redis;
  private luaScriptLoader: LuaScriptLoader;

  constructor(private configService: ConfigService) {
    const redisConfig = this.buildRedisOptions();

    this.client = new Redis(redisConfig);
    this.subscriber = new Redis(redisConfig);
    this.publisher = new Redis(redisConfig);
    
    // Предотвращаем падение процесса при ошибках подключения (unhandled error event)
    const handleError = (clientName: string) => (err: any) => {
      this.logger.error(`Redis client [${clientName}] error: ${err.message}`);
    };

    this.client.on('error', handleError('client'));
    this.subscriber.on('error', handleError('subscriber'));
    this.publisher.on('error', handleError('publisher'));

    this.luaScriptLoader = getLuaScriptLoader();
  }

  /**
   * Собирает конфигурацию ioredis: standalone или Sentinel (HA).
   *
   * Sentinel режим включается через env `REDIS_SENTINELS="host1:26379,host2:26379,host3:26379"`.
   * При failover ioredis сам переключается на новый master — никаких ручных действий.
   * Если переменная не задана — работает в standalone режиме (текущее поведение).
   */
  private buildRedisOptions(): RedisOptions {
    const sentinelsEnv = this.configService.get<string>('REDIS_SENTINELS');
    const password = this.configService.get<string>('REDIS_PASSWORD') || undefined;

    if (sentinelsEnv && sentinelsEnv.trim()) {
      const sentinels = sentinelsEnv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((hp) => {
          const [host, port] = hp.split(':');
          return { host, port: parseInt(port || '26379', 10) };
        });
      const masterName = this.configService.get<string>('REDIS_SENTINEL_MASTER') || 'mymaster';
      this.logger.log(
        `Redis Sentinel mode: master=${masterName}, sentinels=${sentinels.length}`,
      );
      return {
        sentinels,
        name: masterName,
        password,
        sentinelPassword: this.configService.get<string>('REDIS_SENTINEL_PASSWORD') || password,
      };
    }

    return {
      host: this.configService.get<string>('REDIS_HOST') || 'localhost',
      port: this.configService.get<number>('REDIS_PORT') || 6379,
      password,
    };
  }

  async onModuleInit() {
    try {
      await Promise.all([
        this.client.ping(),
        this.subscriber.ping(),
        this.publisher.ping(),
      ]);

      // Загружаем и регистрируем Lua-скрипты
      await this.luaScriptLoader.registerScripts(this.client);
      this.logger.log('Redis initialized and Lua scripts registered');
    } catch (err) {
      this.logger.warn(
        `Redis initialization failed (but app will start): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async onModuleDestroy() {
    this.channelCallbacks.clear();
    await Promise.all([
      this.client.quit(),
      this.subscriber.quit(),
      this.publisher.quit(),
    ]);
  }

  getClient(): Redis {
    return this.client;
  }

  getSubscriber(): Redis {
    return this.subscriber;
  }

  getPublisher(): Redis {
    return this.publisher;
  }

  async set(key: string, value: string, ttl?: number): Promise<void> {
    if (ttl) {
      await this.client.setex(key, ttl, value);
    } else {
      await this.client.set(key, value);
    }
  }

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async del(key: string): Promise<number> {
    return this.client.del(key);
  }

  async exists(key: string): Promise<number> {
    return this.client.exists(key);
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    return this.client.sadd(key, ...members);
  }

  async sismember(key: string, member: string): Promise<number> {
    return this.client.sismember(key, member);
  }

  async smembers(key: string): Promise<string[]> {
    return this.client.smembers(key);
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    return this.client.srem(key, ...members);
  }

  async scard(key: string): Promise<number> {
    return this.client.scard(key);
  }

  /**
   * Возвращает случайный элемент из SET (O(1)).
   * Для выбора победителя: пул 100k+ участников → SRANDMEMBER быстрее чем
   * ORDER BY random() в Postgres (который даёт O(N) seq scan).
   */
  async srandmember(key: string): Promise<string | null> {
    return this.client.srandmember(key);
  }

  /**
   * Возвращает N случайных элементов из SET (с дубликатами при отрицательном count).
   * Используем положительный count — уникальные элементы, для batch-выбора.
   */
  async srandmemberCount(key: string, count: number): Promise<string[]> {
    const result = await this.client.srandmember(key, count);
    return Array.isArray(result) ? result : result ? [result] : [];
  }

  async incr(key: string): Promise<number> {
    return this.client.incr(key);
  }

  async expire(key: string, seconds: number): Promise<number> {
    return this.client.expire(key, seconds);
  }

  async setnx(key: string, value: string): Promise<number> {
    return this.client.setnx(key, value);
  }

  async publish(channel: string, message: string): Promise<number> {
    return this.publisher.publish(channel, message);
  }

  /** Один общий слушатель 'message' — колбэки по каналам. Иначе каждый subscribe() добавлял бы новый listener = утечка памяти. */
  private channelCallbacks = new Map<string, Set<(message: string) => void>>();
  private messageListenerBound = false;

  private ensureMessageListener(): void {
    if (this.messageListenerBound) return;
    this.messageListenerBound = true;
    this.subscriber.on('message', (ch: string, msg: string) => {
      const cbs = this.channelCallbacks.get(ch);
      if (cbs) {
        cbs.forEach((cb) => {
          try {
            cb(msg);
          } catch (err) {
            this.logger.error(
              `Redis subscribe callback error [${ch}]: ${err instanceof Error ? err.message : String(err)}`,
              err instanceof Error ? err.stack : undefined,
            );
          }
        });
      }
    });
  }

  async subscribe(channel: string, callback: (message: string) => void): Promise<void> {
    await this.subscriber.subscribe(channel);
    this.ensureMessageListener();
    if (!this.channelCallbacks.has(channel)) {
      this.channelCallbacks.set(channel, new Set());
    }
    this.channelCallbacks.get(channel)!.add(callback);
  }

  /**
   * Отписывает конкретный колбэк от канала.
   * Если колбэков больше не осталось — отписывается от Redis канала.
   */
  async unsubscribe(channel: string, callback?: (message: string) => void): Promise<void> {
    const cbs = this.channelCallbacks.get(channel);
    if (!cbs) return;

    if (callback) {
      cbs.delete(callback);
    } else {
      cbs.clear();
    }

    if (cbs.size === 0) {
      this.channelCallbacks.delete(channel);
      await this.subscriber.unsubscribe(channel);
    }
  }

  // ============================================================================
  // Bitmap Operations
  // ============================================================================

  async getbit(key: string, offset: number): Promise<number> {
    return this.client.getbit(key, offset);
  }

  async setbit(key: string, offset: number, value: 0 | 1): Promise<number> {
    return this.client.setbit(key, offset, value);
  }

  async bitcount(key: string): Promise<number> {
    return this.client.bitcount(key);
  }

  // ============================================================================
  // Lua Script Execution
  // ============================================================================

  /**
   * Выполняет Lua-скрипт по имени через EVALSHA с автоматическим fallback
   */
  async evalScript(
    scriptName: string,
    keys: string[],
    args: (string | number)[],
  ): Promise<unknown> {
    return this.luaScriptLoader.evalScript(this.client, scriptName, keys, args);
  }

  /**
   * Получает SHA1 хеш загруженного скрипта
   */
  getScriptSha(scriptName: string): string | null {
    return this.luaScriptLoader.getScriptSha(scriptName);
  }

  /**
   * Проверяет, все ли скрипты загружены в Redis
   */
  async checkLuaScripts(): Promise<boolean> {
    return this.luaScriptLoader.checkScripts(this.client);
  }

  // ============================================================================
  // High-Level Participant Registration Methods
  // ============================================================================

  /**
   * Атомарно проверяет и регистрирует участника в розыгрыше
   * Использует Lua-скрипт для предотвращения race conditions
   * 
   * @returns 1 если успешно зарегистрирован, 0 если уже участвовал
   */
  async checkAndRegisterParticipant(
    giveawayId: string,
    twitchUserId: string,
    bitOffset: number,
    isEligible: boolean,
  ): Promise<number> {
    const bitmapKey = `giveaway:bitmap:${giveawayId}`;
    const setKey = `giveaway:participants:${giveawayId}`;
    const countKey = `giveaway:count:eligible:${giveawayId}`;
    const ttl = 24 * 60 * 60; // 24 hours

    const raw = await this.evalScript(
      'check-and-register-participant',
      [bitmapKey, setKey, countKey],
      [bitOffset, twitchUserId, isEligible ? '1' : '0', ttl],
    );
    return Number(raw);
  }

  /**
   * Атомарно проверяет и регистрирует участника в ДВУХ розыгрышах
   * Оптимизация для случая 2 активных розыгрышей на одном канале
   * 
   * @returns [registered1, registered2] - по 1 если зарегистрирован, 0 если уже участвовал
   */
  async checkAndRegisterParticipantDual(
    giveawayId1: string,
    giveawayId2: string,
    twitchUserId: string,
    bitOffset1: number,
    bitOffset2: number,
    isEligible1: boolean,
    isEligible2: boolean,
  ): Promise<[number, number]> {
    const bitmapKey1 = `giveaway:bitmap:${giveawayId1}`;
    const setKey1 = `giveaway:participants:${giveawayId1}`;
    const countKey1 = `giveaway:count:eligible:${giveawayId1}`;

    const bitmapKey2 = `giveaway:bitmap:${giveawayId2}`;
    const setKey2 = `giveaway:participants:${giveawayId2}`;
    const countKey2 = `giveaway:count:eligible:${giveawayId2}`;

    const ttl = 24 * 60 * 60;

    const result = await this.evalScript(
      'check-and-register-dual',
      [bitmapKey1, setKey1, countKey1, bitmapKey2, setKey2, countKey2],
      [
        bitOffset1,
        twitchUserId,
        isEligible1 ? '1' : '0',
        ttl,
        bitOffset2,
        isEligible2 ? '1' : '0',
      ],
    );

    return result as [number, number];
  }

  /**
   * Быстрая проверка участия через bitmap (без регистрации)
   * 
   * @returns true если уже участвовал, false если нет
   */
  async hasParticipatedBitmap(giveawayId: string, bitOffset: number): Promise<boolean> {
    const bitmapKey = `giveaway:bitmap:${giveawayId}`;
    const result = await this.evalScript('check-participation', [bitmapKey], [bitOffset]);
    return Number(result) === 1;
  }
}
