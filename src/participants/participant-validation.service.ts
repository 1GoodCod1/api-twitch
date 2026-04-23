import { Injectable } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import { InjectQueue } from '@nestjs/bull';
import type Bull from 'bull';
import { GiveawayRule } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { RulesEngineService } from '../rules-engine/rules-engine.service.js';
import { ParticipantRegistrationService } from './participant-registration.service.js';
import { PARTICIPANT_VALIDATION_QUEUE } from './constants.js';
import { GIVEAWAY_REDIS_CHANNELS } from '../twitch-chat/giveaway-redis.constants.js';

/**
 * Slow Path сервис для валидации участников с проверкой правил
 * Обрабатывает участников асинхронно через Bull queue
 */

export interface ParticipantValidationJob {
  giveawayId: string;
  userId: string;
  twitchUserId: string;
  twitchUsername: string;
  message?: string;
  channelId: string;
  streamerId: string;
  accessToken: string;
  rules: GiveawayRule;
  /** Timestamp исходного chat-сообщения — нужен, чтобы фронт смог замёрджить обновление статуса по ключу (userId,message,секунда). */
  entryTimestamp: string;
}

@Processor(PARTICIPANT_VALIDATION_QUEUE)
@Injectable()
export class ParticipantValidationService {
  constructor(
    private prisma: PrismaService,
    private redisService: RedisService,
    private rulesEngine: RulesEngineService,
    private participantRegistration: ParticipantRegistrationService,
    @InjectQueue(PARTICIPANT_VALIDATION_QUEUE) private validationQueue: Bull.Queue,
  ) {}

  /**
   * Добавляет участника в очередь на валидацию (Slow Path)
   * Сначала регистрируем через bitmap как "provisionally" (не eligible),
   * затем асинхронно проверяем правила
   */
  async queueParticipantValidation(
    giveawayId: string,
    userId: string,
    twitchUserId: string,
    twitchUsername: string,
    message: string | undefined,
    channelId: string,
    streamerId: string,
    accessToken: string,
    rules: GiveawayRule,
    entryTimestamp: Date,
  ): Promise<{ queued: boolean; alreadyParticipated: boolean }> {
    // Быстрая проверка участия через bitmap
    const alreadyParticipated = await this.participantRegistration.hasParticipated(
      giveawayId,
      twitchUserId,
    );

    if (alreadyParticipated) {
      return { queued: false, alreadyParticipated: true };
    }

    // Регистрируем provisionally (как не eligible, будет обновлено после проверки)
    const { registered } = await this.participantRegistration.registerParticipantFastPath(
      giveawayId,
      userId,
      twitchUserId,
      twitchUsername,
      message,
      false, // provisionally не eligible
    );

    if (!registered) {
      return { queued: false, alreadyParticipated: true };
    }

    // Добавляем в очередь на асинхронную валидацию
    await this.validationQueue.add(
      {
        giveawayId,
        userId,
        twitchUserId,
        twitchUsername,
        message,
        channelId,
        streamerId,
        accessToken,
        rules,
        entryTimestamp: entryTimestamp.toISOString(),
      },
      {
        attempts: 3, // Retry до 3 раз при ошибках API
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: true,
        removeOnFail: false,
      },
    );

    return { queued: true, alreadyParticipated: false };
  }

  /**
   * Bull worker: обрабатывает валидацию участника.
   * concurrency=15 — backpressure для 50k+ зрителей: держим нагрузку на Helix под rate limit,
   * но параллелим достаточно, чтобы не копить очередь в часы пик.
   */
  @Process({ concurrency: 15 })
  async processParticipantValidation(job: Bull.Job<ParticipantValidationJob>) {
    const {
      giveawayId,
      userId,
      twitchUserId,
      twitchUsername,
      message,
      channelId,
      streamerId,
      accessToken,
      rules,
      entryTimestamp,
    } = job.data;

    try {
      // Проверяем правила через RulesEngine
      const evaluation = await this.rulesEngine.evaluateRules(
        giveawayId,
        { twitchUserId, twitchUsername },
        rules,
        accessToken,
        channelId,
      );

      // Обновляем eligibility в БД
      await this.prisma.participant.update({
        where: {
          giveawayId_userId: {
            giveawayId,
            userId,
          },
        },
        data: {
          isEligible: evaluation.eligible,
          rejectionReason: evaluation.rejectionReason,
        },
      });

      // Если eligible, увеличиваем счетчик в Redis и публикуем новый participant-count
      if (evaluation.eligible) {
        const countKey = `giveaway:count:eligible:${giveawayId}`;
        const newCount = await this.redisService.incr(countKey);
        await this.redisService.expire(countKey, 24 * 60 * 60);

        await this.redisService.publish(
          GIVEAWAY_REDIS_CHANNELS.wildcard,
          JSON.stringify({
            event: 'participant-count',
            giveawayId,
            streamerId,
            payload: { count: newCount },
          }),
        );
      }

      // Обновляем статус chat-сообщения на фронте: заменяем «Проверяем правила участия...»
      // на финальный eligible/rejectionReason. Ключ мёрджа на фронте = userId+message+секунда,
      // поэтому передаём исходный entryTimestamp.
      await this.redisService.publish(
        GIVEAWAY_REDIS_CHANNELS.wildcard,
        JSON.stringify({
          event: 'chat-message-update',
          giveawayId,
          streamerId,
          payload: {
            userId,
            username: twitchUsername,
            message: message ?? '',
            timestamp: entryTimestamp,
            isParticipant: evaluation.eligible,
            eligible: evaluation.eligible,
            rejectionReason: evaluation.rejectionReason,
          },
        }),
      );

      console.log(
        `Validated participant ${twitchUsername} for giveaway ${giveawayId}: ${evaluation.eligible ? 'ELIGIBLE' : 'NOT ELIGIBLE'}`,
      );

      return {
        success: true,
        eligible: evaluation.eligible,
        rejectionReason: evaluation.rejectionReason,
      };
    } catch (error) {
      console.error(`Failed to validate participant ${twitchUsername}:`, error);
      throw error; // Bull будет retry
    }
  }

  /**
   * Получить статистику очереди валидации
   */
  async getQueueStats(): Promise<{
    waiting: number;
    active: number;
    completed: number;
    failed: number;
    delayed: number;
  }> {
    const counts = await this.validationQueue.getJobCounts();
    return counts;
  }

  /**
   * Очистить завершенные и failed jobs (для maintenance)
   */
  async cleanQueue(): Promise<void> {
    await this.validationQueue.clean(1000, 'completed');
    await this.validationQueue.clean(1000, 'failed');
  }
}
