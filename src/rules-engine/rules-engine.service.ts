import { hasEverWonOnChannel } from '../common/channel-wins.js';
import { Injectable } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { TwitchService } from '../twitch/twitch.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ViewerStatsService, type ViewerStats } from './viewer-stats.service.js';
import { GiveawayRule } from '@prisma/client';

/** Код правила, которое не прошло. messages / watchtime — «пока не прошёл», может пройти позже. */
export type FailedRule =
  | 'follow'
  | 'account'
  | 'sub'
  | 'vip'
  | 'mod'
  | 'messages'
  | 'watchtime'
  | 'cooldown'
  | 'never_won';

export interface RuleEvaluationResult {
  eligible: boolean;
  failed?: FailedRule[];
  rejectionReason?: string;
}

export interface ParticipantData {
  twitchUserId: string;
  twitchUsername: string;
  followerDays?: number;
  accountAgeDays?: number;
  isSubscriber?: boolean;
  isVip?: boolean;
  isMod?: boolean;
  messagesCount?: number;
  watchtimeMinutes?: number;
}

// TTL для различных типов кеша (в секундах)
const CACHE_TTL = {
  ACCOUNT_AGE: 24 * 60 * 60, // 24 часа (стабильные данные)
  FOLLOWAGE: 10 * 60, // 10 минут (может измениться)
  SUBSCRIPTION: 10 * 60, // 10 мин — per-user fallback при отсутствии батч-сета; основной путь — SUBSCRIBER_SET
  SUBSCRIBER_SET: 10 * 60, // 10 минут — батч-список подписчиков канала
  VIP_STATUS: 5 * 60, // 5 минут
  MOD_STATUS: 5 * 60, // 5 минут
  MESSAGES_COUNT: 5 * 60, // 5 минут
  RULES_RESULT: 60 * 60, // 1 час (результат оценки правил)
};

@Injectable()
export class RulesEngineService {
  // In-flight request deduplication (предотвращает одновременные запросы для одного пользователя)
  private pendingRequests: Map<string, Promise<unknown>> = new Map();

  constructor(
    private redisService: RedisService,
    private twitchService: TwitchService,
    private prisma: PrismaService,
    private viewerStats: ViewerStatsService,
  ) {}

  /**
   * Дедупликация одновременных запросов
   * Если запрос для ключа уже выполняется, возвращаем существующий Promise
   */
  private async deduplicateRequest<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (this.pendingRequests.has(key)) {
      return this.pendingRequests.get(key) as Promise<T>;
    }

    const promise = fn().finally(() => {
      this.pendingRequests.delete(key);
    });

    this.pendingRequests.set(key, promise);
    return promise;
  }

  /**
   * При старте розыгрыша с subOnly — заранее заполняет Redis SET id подписчиков (Helix /subscriptions батчами).
   * Снижает гонку «первые N участников параллельно дергают populate» и нагрузку на per-user fallback.
   */
  async prefetchSubscriberSetForChannel(channelId: string, accessToken: string): Promise<void> {
    const setKey = `twitch:subs:set:${channelId}`;
    const readyKey = `twitch:subs:ready:${channelId}`;
    await this.populateSubscriberSet(channelId, accessToken, setKey, readyKey);
  }

  async evaluateRules(
    giveawayId: string,
    participantData: ParticipantData,
    rules: GiveawayRule,
    accessToken: string,
    channelId: string,
  ): Promise<RuleEvaluationResult> {
    const cacheKey = `rules:${giveawayId}:${participantData.twitchUserId}`;

    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      return JSON.parse(cached);
    }

    let eligible = true;
    const rejectionReasons: string[] = [];
    const failed: FailedRule[] = [];

    if (rules.followWithinDays != null && rules.followWithinDays > 0) {
      if (participantData.followerDays === undefined) {
        const followage = await this.getFollowage(
          participantData.twitchUserId,
          channelId,
          accessToken,
        );
        participantData.followerDays = followage;
      }
      if (participantData.followerDays == null || participantData.followerDays < 0) {
        eligible = false;
        failed.push('follow');
        rejectionReasons.push('Фоллов: не фолловер канала');
      } else if (participantData.followerDays > rules.followWithinDays) {
        eligible = false;
        failed.push('follow');
        rejectionReasons.push(
          `Фоллов: ${this.fmtDays(participantData.followerDays)} — нужно не дольше ${this.fmtDays(rules.followWithinDays)}`,
        );
      }
    }

    // accountAgeDaysMin = 0 / null / undefined означает «фильтр выключен» (truthy-проверка намеренная).
    if (rules.accountAgeDaysMin) {
      if (!participantData.accountAgeDays) {
        const accountAge = await this.getAccountAge(participantData.twitchUserId, accessToken);
        participantData.accountAgeDays = accountAge;
      }

      if (participantData.accountAgeDays < rules.accountAgeDaysMin) {
        eligible = false;
        failed.push('account');
        rejectionReasons.push(
          `Возраст аккаунта: ${this.fmtDays(participantData.accountAgeDays)} — нужно от ${this.fmtDays(rules.accountAgeDaysMin)}`,
        );
      }
    }

    if (rules.subOnly) {
      if (!participantData.isSubscriber) {
        const isSub = await this.checkSubscription(
          participantData.twitchUserId,
          channelId,
          accessToken,
        );
        participantData.isSubscriber = isSub;
      }

      if (!participantData.isSubscriber) {
        eligible = false;
        failed.push('sub');
        rejectionReasons.push('Подписка: нет — нужна подписка на канал');
      }
    }

    if (rules.excludeVip) {
      if (participantData.isVip === undefined) {
        const isVip = await this.checkVipStatus(
          participantData.twitchUserId,
          channelId,
          accessToken,
        );
        participantData.isVip = isVip;
      }

      if (participantData.isVip) {
        eligible = false;
        failed.push('vip');
        rejectionReasons.push('VIP: в этом розыгрыше не участвуют');
      }
    }

    if (rules.excludeMod) {
      if (participantData.isMod === undefined) {
        const isMod = await this.checkModStatus(
          participantData.twitchUserId,
          channelId,
          accessToken,
        );
        participantData.isMod = isMod;
      }

      if (participantData.isMod) {
        eligible = false;
        failed.push('mod');
        rejectionReasons.push('Модератор: в этом розыгрыше не участвуют');
      }
    }

    // Сообщения и watchtime — вся история зрителя на канале (ChannelViewer + ещё не перенесённое)
    let stats: ViewerStats | null = null;
    if (rules.messagesMin || rules.watchtimeMinMinutes) {
      stats = await this.viewerStats.get(rules.streamerId, channelId, participantData.twitchUserId);
    }

    if (rules.messagesMin) {
      const messagesCount = stats?.messages ?? 0;
      if (messagesCount < rules.messagesMin) {
        eligible = false;
        failed.push('messages');
        rejectionReasons.push(`Сообщения: ${messagesCount} из ${rules.messagesMin}`);
      }
    }

    // Время в чате: от первого сообщения зрителя на этом стриме
    let timeBased = false;
    if (rules.watchtimeMinMinutes) {
      const minutes = stats?.watchMinutes ?? 0;
      if (minutes < rules.watchtimeMinMinutes) {
        eligible = false;
        timeBased = true;
        failed.push('watchtime');
        rejectionReasons.push(
          `Время на стриме: ${this.fmtMinutes(minutes)} из ${this.fmtMinutes(rules.watchtimeMinMinutes)}`,
        );
      }
    }

    // Кулдаун победителя на этом канале
    if (rules.cooldownHours) {
      const since = new Date(Date.now() - rules.cooldownHours * 60 * 60 * 1000);
      const lastWin = await this.prisma.winner.findFirst({
        where: {
          streamerId: rules.streamerId,
          twitchUserId: participantData.twitchUserId,
          status: 'WON',
          wonAt: { gte: since },
        },
        orderBy: { wonAt: 'desc' },
        select: { wonAt: true },
      });
      if (lastWin) {
        eligible = false;
        timeBased = true;
        const leftMs = lastWin.wonAt.getTime() + rules.cooldownHours * 60 * 60 * 1000 - Date.now();
        // До минуты: «5 дн 4 ч 12 мин», нулевые части не пишем
        const leftMin = Math.max(1, Math.ceil(leftMs / 60_000));
        const parts = [
          Math.floor(leftMin / 1440) ? `${Math.floor(leftMin / 1440)} дн` : '',
          Math.floor((leftMin % 1440) / 60) ? `${Math.floor((leftMin % 1440) / 60)} ч` : '',
          leftMin % 60 ? `${leftMin % 60} мин` : '',
        ];
        const left = parts.filter(Boolean).join(' ') || '1 мин';
        failed.push('cooldown');
        rejectionReasons.push(`Кулдаун: выиграл недавно — снова через ${left}`);
      }
    }

    // Только новички: кто уже выигрывал на этом канале (розыгрыш или раздача) — не участвует
    if (rules.neverWonOnly) {
      if (await hasEverWonOnChannel(this.prisma, rules.streamerId, participantData.twitchUserId)) {
        eligible = false;
        failed.push('never_won');
        rejectionReasons.push(
          'Уже выигрывал на этом канале — розыгрыш только для тех, кто ещё не выигрывал',
        );
      }
    }

    const result: RuleEvaluationResult = {
      eligible,
      rejectionReason: rejectionReasons.length > 0 ? rejectionReasons.join('; ') : undefined,
      failed: failed.length > 0 ? failed : undefined,
    };

    // Отказ по времени или по числу сообщений со временем может пройти — такой результат держим минуту:
    // фоновая проверка при входе не должна «запереть» участника до розыгрыша.
    const onlySoft =
      failed.length > 0 && failed.every((c) => c === 'messages' || c === 'watchtime');
    const ttl = eligible
      ? CACHE_TTL.RULES_RESULT
      : onlySoft
        ? 3
        : timeBased
          ? 60
          : CACHE_TTL.RULES_RESULT;
    await this.redisService.set(cacheKey, JSON.stringify(result), ttl);

    return result;
  }

  /**
   * Дней с момента подписки; -1 если не подписан.
   * Использует агрессивное кеширование и дедупликацию запросов
   */
  private async getFollowage(
    userId: string,
    channelId: string,
    accessToken: string,
  ): Promise<number> {
    const cacheKey = `twitch:user:${userId}:followage:${channelId}`;

    // Проверяем кеш
    const cached = await this.redisService.get(cacheKey);
    if (cached !== null) {
      return parseInt(cached, 10);
    }

    // Дедупликация одновременных запросов
    return this.deduplicateRequest(cacheKey, async () => {
      try {
        const follow = await this.twitchService.getFollowStatus(userId, channelId, accessToken);
        if (!follow) {
          await this.redisService.set(cacheKey, '-1', CACHE_TTL.FOLLOWAGE);
          return -1;
        }

        const followDate = follow.followDate;
        const now = new Date();
        const diffTime = Math.abs(now.getTime() - followDate.getTime());
        const days = Math.floor(diffTime / (1000 * 60 * 60 * 24));

        await this.redisService.set(cacheKey, days.toString(), CACHE_TTL.FOLLOWAGE);
        return days;
      } catch (error) {
        console.error(`Error fetching followage for user ${userId}:`, error);
        await this.redisService.set(cacheKey, '-1', CACHE_TTL.FOLLOWAGE);
        return -1;
      }
    });
  }

  /**
   * Возраст аккаунта в днях.
   * Использует долгосрочное кеширование (24 часа)
   */
  private async getAccountAge(userId: string, accessToken: string): Promise<number> {
    const cacheKey = `twitch:user:${userId}:account_age`;

    // Проверяем кеш
    const cached = await this.redisService.get(cacheKey);
    if (cached !== null) {
      return parseInt(cached, 10);
    }

    // Дедупликация одновременных запросов
    return this.deduplicateRequest(cacheKey, async () => {
      try {
        const user = await this.twitchService.getUserById(userId, accessToken);
        if (!user || !user.created_at) {
          await this.redisService.set(cacheKey, '0', CACHE_TTL.ACCOUNT_AGE);
          return 0;
        }

        const createdDate = new Date(user.created_at);
        const now = new Date();
        const diffTime = Math.abs(now.getTime() - createdDate.getTime());
        const days = Math.floor(diffTime / (1000 * 60 * 60 * 24));

        await this.redisService.set(cacheKey, days.toString(), CACHE_TTL.ACCOUNT_AGE);
        return days;
      } catch (error) {
        console.error(`Error fetching account age for user ${userId}:`, error);
        await this.redisService.set(cacheKey, '0', CACHE_TTL.ACCOUNT_AGE);
        return 0;
      }
    });
  }

  /**
   * Проверка подписки через батч-список подписчиков канала (Redis SET).
   * При 50k+ зрителях per-user вызов Helix получает 429 за секунды; батч-пагинация раз в 10 мин дешевле.
   * Фолбэк на per-user запрос только если сет пуст (например, пермишн subscriptions:read отсутствует).
   */
  private async checkSubscription(
    userId: string,
    channelId: string,
    accessToken: string,
  ): Promise<boolean> {
    const setKey = `twitch:subs:set:${channelId}`;
    const readyKey = `twitch:subs:ready:${channelId}`;

    const ready = await this.redisService.get(readyKey);
    if (ready === '1') {
      const member = await this.redisService.sismember(setKey, userId);
      return member === 1;
    }

    await this.deduplicateRequest(`subs-populate:${channelId}`, async () => {
      const stillReady = await this.redisService.get(readyKey);
      if (stillReady === '1') return;
      await this.populateSubscriberSet(channelId, accessToken, setKey, readyKey);
    });

    const readyAfter = await this.redisService.get(readyKey);
    if (readyAfter === '1') {
      const member = await this.redisService.sismember(setKey, userId);
      return member === 1;
    }

    // Фолбэк: per-user проверка, если батч не сработал (нет скоупа/ошибка API).
    const cacheKey = `twitch:user:${userId}:sub:${channelId}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached !== null) return cached === '1';

    return this.deduplicateRequest(cacheKey, async () => {
      try {
        const subscription = await this.twitchService.getSubscriptionStatus(
          userId,
          channelId,
          accessToken,
        );
        const isSub = !!subscription;
        await this.redisService.set(cacheKey, isSub ? '1' : '0', CACHE_TTL.SUBSCRIPTION);
        return isSub;
      } catch (error) {
        console.error(`Error checking subscription for user ${userId}:`, error);
        await this.redisService.set(cacheKey, '0', CACHE_TTL.SUBSCRIPTION);
        return false;
      }
    });
  }

  private async populateSubscriberSet(
    channelId: string,
    accessToken: string,
    setKey: string,
    readyKey: string,
  ): Promise<void> {
    try {
      const ids = await this.twitchService.getChannelSubscriberIds(channelId, accessToken);
      const client = this.redisService.getClient();
      const pipeline = client.multi();
      pipeline.del(setKey);
      if (ids.length > 0) {
        // SADD батчами по 1000, чтобы не упираться в размер argv
        const CHUNK = 1000;
        for (let i = 0; i < ids.length; i += CHUNK) {
          pipeline.sadd(setKey, ...ids.slice(i, i + CHUNK));
        }
      }
      pipeline.expire(setKey, CACHE_TTL.SUBSCRIBER_SET);
      pipeline.set(readyKey, '1', 'EX', CACHE_TTL.SUBSCRIBER_SET);
      await pipeline.exec();
    } catch (error) {
      console.error(`Error populating subscriber set for channel ${channelId}:`, error);
    }
  }

  /**
   * Проверка VIP статуса.
   * Кеширование 5 минут
   */
  private async checkVipStatus(
    userId: string,
    channelId: string,
    accessToken: string,
  ): Promise<boolean> {
    const cacheKey = `twitch:user:${userId}:vip:${channelId}`;

    // Проверяем кеш
    const cached = await this.redisService.get(cacheKey);
    if (cached !== null) {
      return cached === '1';
    }

    // Дедупликация одновременных запросов
    return this.deduplicateRequest(cacheKey, async () => {
      try {
        const vipList = await this.twitchService.getVipList(channelId, accessToken);
        const isVip = vipList.includes(userId);

        await this.redisService.set(cacheKey, isVip ? '1' : '0', CACHE_TTL.VIP_STATUS);
        return isVip;
      } catch (error) {
        console.error(`Error checking VIP status for user ${userId}:`, error);
        await this.redisService.set(cacheKey, '0', CACHE_TTL.VIP_STATUS);
        return false;
      }
    });
  }

  /**
   * Проверка модератора.
   * Кеширование 5 минут
   */
  private async checkModStatus(
    userId: string,
    channelId: string,
    accessToken: string,
  ): Promise<boolean> {
    const cacheKey = `twitch:user:${userId}:mod:${channelId}`;

    // Проверяем кеш
    const cached = await this.redisService.get(cacheKey);
    if (cached !== null) {
      return cached === '1';
    }

    // Дедупликация одновременных запросов
    return this.deduplicateRequest(cacheKey, async () => {
      try {
        const modList = await this.twitchService.getModerators(channelId, accessToken);
        const isMod = modList.includes(userId);

        await this.redisService.set(cacheKey, isMod ? '1' : '0', CACHE_TTL.MOD_STATUS);
        return isMod;
      } catch (error) {
        console.error(`Error checking mod status for user ${userId}:`, error);
        await this.redisService.set(cacheKey, '0', CACHE_TTL.MOD_STATUS);
        return false;
      }
    });
  }

  /** «7 лет», «3 мес», «12 дн» — для понятных причин отказа. */
  private fmtDays(d: number): string {
    const plural = (n: number, one: string, few: string, many: string) => {
      const a = n % 10;
      const b = n % 100;
      if (a === 1 && b !== 11) return one;
      if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return few;
      return many;
    };
    // С точностью до дней: «6 лет 4 мес 12 дн»; нулевые части не пишем
    const total = Math.max(0, Math.floor(d));
    const y = Math.floor(total / 365);
    const mo = Math.floor((total % 365) / 30);
    const dd = (total % 365) % 30;
    const parts: string[] = [];
    if (y) parts.push(`${y} ${plural(y, 'год', 'года', 'лет')}`);
    if (mo) parts.push(`${mo} мес`);
    if (dd || parts.length === 0) parts.push(`${dd} дн`);
    return parts.join(' ');
  }

  /** «2 дн 3 ч 5 мин», «1 ч», «0 мин» — нулевые части не пишем */
  private fmtMinutes(m: number): string {
    const total = Math.max(0, Math.floor(m));
    const parts = [
      Math.floor(total / 1440) ? `${Math.floor(total / 1440)} дн` : '',
      Math.floor((total % 1440) / 60) ? `${Math.floor((total % 1440) / 60)} ч` : '',
      total % 60 ? `${total % 60} мин` : '',
    ].filter(Boolean);
    return parts.length ? parts.join(' ') : '0 мин';
  }

  async invalidateRulesCache(giveawayId: string): Promise<void> {
    const pattern = `rules:${giveawayId}:*`;
    const client = this.redisService.getClient();
    const keys: string[] = [];
    let cursor = '0';
    do {
      const [nextCursor, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = nextCursor;
      keys.push(...batch);
    } while (cursor !== '0');

    if (keys.length > 0) {
      await Promise.all(keys.map((key: string) => this.redisService.del(key)));
    }
  }
}
