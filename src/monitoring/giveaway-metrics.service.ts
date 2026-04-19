import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import type Bull from 'bull';
import { RedisService } from '../redis/redis.service.js';
import { ParticipantRegistrationService } from '../participants/participant-registration.service.js';
import { CHAT_MESSAGES_QUEUE } from '../twitch-chat/constants.js';
import { PARTICIPANT_VALIDATION_QUEUE } from '../participants/constants.js';

/**
 * Сервис мониторинга производительности системы розыгрышей
 * Отслеживает метрики для обнаружения проблем и адаптивной настройки
 */

export interface GiveawayMetrics {
  timestamp: Date;
  
  // Queue metrics
  chatQueueWaiting: number;
  chatQueueActive: number;
  chatQueueDelayed: number;
  chatQueueFailed: number;
  
  validationQueueWaiting: number;
  validationQueueActive: number;
  validationQueueDelayed: number;
  validationQueueFailed: number;
  
  // Buffer metrics
  participantBufferSize: number;
  
  // Redis metrics
  redisMemoryUsed?: number;
  redisConnectedClients?: number;
  
  // Performance metrics
  messageProcessingRate: number; // messages per second
  participantRegistrationRate: number; // participants per second
}

export interface PerformanceConfig {
  batchSize: number;
  batchInterval: number;
  enableSampling: boolean;
  samplingRate: number;
}

export interface GiveawayDetailedStats {
  metrics: GiveawayMetrics;
  config: PerformanceConfig;
  health: {
    chatQueueHealthy: boolean;
    validationQueueHealthy: boolean;
    bufferHealthy: boolean;
    overallHealthy: boolean;
  };
  recommendations: string[];
}

@Injectable()
export class GiveawayMetricsService implements OnModuleInit, OnModuleDestroy {
  private metricsTimer: ReturnType<typeof setInterval> | null = null;
  private lastMetrics: GiveawayMetrics | null = null;
  
  // Счетчики для расчета rate
  private messageCount = 0;
  private participantCount = 0;
  private lastCounterReset = Date.now();

  constructor(
    @InjectQueue(CHAT_MESSAGES_QUEUE) private chatQueue: Bull.Queue,
    @InjectQueue(PARTICIPANT_VALIDATION_QUEUE) private validationQueue: Bull.Queue,
    private redisService: RedisService,
    private participantRegistration: ParticipantRegistrationService,
  ) {}

  async onModuleInit() {
    // Собираем метрики каждые 10 секунд
    this.metricsTimer = setInterval(() => this.collectMetrics(), 10000);
    console.log('GiveawayMetricsService: Started metrics collection');
  }

  async onModuleDestroy() {
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }
  }

  /**
   * Инкрементирует счетчик обработанных сообщений
   */
  incrementMessageCount(): void {
    this.messageCount++;
  }

  /**
   * Инкрементирует счетчик зарегистрированных участников
   */
  incrementParticipantCount(): void {
    this.participantCount++;
  }

  /**
   * Собирает текущие метрики системы
   */
  async collectMetrics(): Promise<GiveawayMetrics> {
    try {
      // Queue metrics
      const chatCounts = await this.chatQueue.getJobCounts();
      const validationCounts = await this.validationQueue.getJobCounts();

      // Buffer metrics
      const participantBufferSize = this.participantRegistration.getBufferSize();

      // Performance metrics
      const now = Date.now();
      const elapsedSeconds = (now - this.lastCounterReset) / 1000;
      const messageProcessingRate = this.messageCount / elapsedSeconds;
      const participantRegistrationRate = this.participantCount / elapsedSeconds;

      // Reset counters
      this.messageCount = 0;
      this.participantCount = 0;
      this.lastCounterReset = now;

      // Redis metrics (optional, can be expensive)
      let redisMemoryUsed: number | undefined;
      let redisConnectedClients: number | undefined;
      
      try {
        const redisInfo = await this.redisService.getClient().info('memory');
        const memoryMatch = redisInfo.match(/used_memory:(\d+)/);
        if (memoryMatch) {
          redisMemoryUsed = parseInt(memoryMatch[1], 10);
        }
        
        const clientsInfo = await this.redisService.getClient().info('clients');
        const clientsMatch = clientsInfo.match(/connected_clients:(\d+)/);
        if (clientsMatch) {
          redisConnectedClients = parseInt(clientsMatch[1], 10);
        }
      } catch (error) {
        console.warn('Failed to fetch Redis metrics:', error);
      }

      const metrics: GiveawayMetrics = {
        timestamp: new Date(),
        chatQueueWaiting: chatCounts.waiting || 0,
        chatQueueActive: chatCounts.active || 0,
        chatQueueDelayed: chatCounts.delayed || 0,
        chatQueueFailed: chatCounts.failed || 0,
        validationQueueWaiting: validationCounts.waiting || 0,
        validationQueueActive: validationCounts.active || 0,
        validationQueueDelayed: validationCounts.delayed || 0,
        validationQueueFailed: validationCounts.failed || 0,
        participantBufferSize,
        redisMemoryUsed,
        redisConnectedClients,
        messageProcessingRate,
        participantRegistrationRate,
      };

      this.lastMetrics = metrics;

      // Логируем если есть проблемы
      this.checkAlerts(metrics);

      return metrics;
    } catch (error) {
      console.error('Error collecting metrics:', error);
      throw error;
    }
  }

  /**
   * Получить последние собранные метрики
   */
  getLastMetrics(): GiveawayMetrics | null {
    return this.lastMetrics;
  }

  /**
   * Получить адаптивную конфигурацию на основе текущей нагрузки
   */
  getAdaptiveConfig(): PerformanceConfig {
    if (!this.lastMetrics) {
      // Defaults
      return {
        batchSize: 100,
        batchInterval: 500,
        enableSampling: false,
        samplingRate: 1.0,
      };
    }

    const messageRate = this.lastMetrics.messageProcessingRate;
    const queueBacklog = this.lastMetrics.chatQueueWaiting;

    // Адаптивная настройка на основе нагрузки
    let batchSize = 100;
    let batchInterval = 500;
    let enableSampling = false;
    let samplingRate = 1.0;

    if (messageRate < 500 && queueBacklog < 1000) {
      // Нормальная нагрузка
      batchSize = 100;
      batchInterval = 500;
      enableSampling = false;
      samplingRate = 1.0;
    } else if (messageRate < 1000 && queueBacklog < 5000) {
      // Средняя нагрузка - увеличиваем батчи
      batchSize = 500;
      batchInterval = 1000;
      enableSampling = false;
      samplingRate = 1.0;
    } else if (messageRate < 2000 && queueBacklog < 10000) {
      // Высокая нагрузка - максимальные батчи
      batchSize = 1000;
      batchInterval = 2000;
      enableSampling = false;
      samplingRate = 1.0;
    } else {
      // Экстремальная нагрузка - включаем sampling
      batchSize = 1000;
      batchInterval = 2000;
      enableSampling = true;
      samplingRate = Math.max(0.3, 1000 / messageRate); // Не менее 30% сообщений
    }

    return {
      batchSize,
      batchInterval,
      enableSampling,
      samplingRate,
    };
  }

  /**
   * Проверка алертов на основе метрик
   */
  private checkAlerts(metrics: GiveawayMetrics): void {
    const alerts: string[] = [];

    // Alert: Очередь сообщений переполнена
    if (metrics.chatQueueWaiting > 10000) {
      alerts.push(`⚠️ Chat queue backlog: ${metrics.chatQueueWaiting} (> 10k)`);
    }

    // Alert: Очередь валидации переполнена
    if (metrics.validationQueueWaiting > 5000) {
      alerts.push(`⚠️ Validation queue backlog: ${metrics.validationQueueWaiting} (> 5k)`);
    }

    // Alert: Много failed jobs
    if (metrics.chatQueueFailed > 100) {
      alerts.push(`❌ Chat queue failed jobs: ${metrics.chatQueueFailed}`);
    }

    if (metrics.validationQueueFailed > 50) {
      alerts.push(`❌ Validation queue failed jobs: ${metrics.validationQueueFailed}`);
    }

    // Alert: Высокая скорость обработки (возможно DDOS или бот атака)
    if (metrics.messageProcessingRate > 5000) {
      alerts.push(`🚨 Very high message rate: ${metrics.messageProcessingRate.toFixed(0)} msg/sec`);
    }

    // Alert: Буфер участников переполнен
    if (metrics.participantBufferSize > 5000) {
      alerts.push(`⚠️ Participant buffer size: ${metrics.participantBufferSize} (> 5k)`);
    }

    // Alert: Высокое использование Redis памяти (> 1 GB)
    if (metrics.redisMemoryUsed && metrics.redisMemoryUsed > 1024 * 1024 * 1024) {
      const memoryMB = (metrics.redisMemoryUsed / (1024 * 1024)).toFixed(0);
      alerts.push(`⚠️ Redis memory usage: ${memoryMB} MB`);
    }

    // Логируем алерты
    if (alerts.length > 0) {
      console.warn('='.repeat(60));
      console.warn('GIVEAWAY METRICS ALERTS:');
      alerts.forEach((alert) => console.warn(alert));
      console.warn('='.repeat(60));
    }

    // Логируем общую статистику
    console.log(
      `Metrics: ${metrics.messageProcessingRate.toFixed(0)} msg/sec, ` +
      `${metrics.participantRegistrationRate.toFixed(0)} reg/sec, ` +
      `Queue: ${metrics.chatQueueWaiting}/${metrics.validationQueueWaiting}, ` +
      `Buffer: ${metrics.participantBufferSize}`,
    );
  }

  /**
   * Получить детальную статистику для dashboard
   */
  async getDetailedStats(): Promise<GiveawayDetailedStats> {
    const metrics = await this.collectMetrics();
    const config = this.getAdaptiveConfig();

    return {
      metrics,
      config,
      health: {
        chatQueueHealthy: metrics.chatQueueWaiting < 5000 && metrics.chatQueueFailed < 100,
        validationQueueHealthy: metrics.validationQueueWaiting < 2000 && metrics.validationQueueFailed < 50,
        bufferHealthy: metrics.participantBufferSize < 2000,
        overallHealthy: 
          metrics.chatQueueWaiting < 5000 &&
          metrics.validationQueueWaiting < 2000 &&
          metrics.participantBufferSize < 2000 &&
          metrics.chatQueueFailed < 100,
      },
      recommendations: this.getRecommendations(metrics),
    };
  }

  /**
   * Получить рекомендации на основе метрик
   */
  private getRecommendations(metrics: GiveawayMetrics): string[] {
    const recommendations: string[] = [];

    if (metrics.chatQueueWaiting > 5000) {
      recommendations.push('Consider increasing Bull concurrency for chat-messages queue');
    }

    if (metrics.validationQueueWaiting > 2000) {
      recommendations.push('Consider increasing Bull concurrency for participant-validation queue');
    }

    if (metrics.messageProcessingRate > 2000) {
      recommendations.push('High message rate detected - sampling may be beneficial');
    }

    if (metrics.participantBufferSize > 2000) {
      recommendations.push('Consider reducing participant batch interval for faster DB writes');
    }

    if (metrics.redisMemoryUsed && metrics.redisMemoryUsed > 1024 * 1024 * 1024) {
      recommendations.push('Consider enabling Redis eviction policy or increasing memory limit');
    }

    return recommendations;
  }
}
