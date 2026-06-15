import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import type Bull from 'bull';
import { RedisService } from '../redis/redis.service.js';
import { ParticipantRegistrationService } from '../participants/participant-registration.service.js';
import { CHAT_MESSAGES_QUEUE } from '../twitch-chat/constants.js';
import { PromService } from '../metrics/prom.service.js';

export interface GiveawayMetrics {
  timestamp: Date;
  chatQueueWaiting: number;
  chatQueueActive: number;
  chatQueueDelayed: number;
  chatQueueFailed: number;
  participantBufferSize: number;
  redisMemoryUsed?: number;
  redisConnectedClients?: number;
  messageProcessingRate: number;
  participantRegistrationRate: number;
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
    bufferHealthy: boolean;
    overallHealthy: boolean;
  };
  recommendations: string[];
}

@Injectable()
export class GiveawayMetricsService implements OnModuleInit, OnModuleDestroy {
  private metricsTimer: ReturnType<typeof setInterval> | null = null;
  private lastMetrics: GiveawayMetrics | null = null; 
  private messageCount = 0;
  private participantCount = 0;
  private lastCounterReset = Date.now();

  constructor(
    @InjectQueue(CHAT_MESSAGES_QUEUE) private chatQueue: Bull.Queue,
    private redisService: RedisService,
    private participantRegistration: ParticipantRegistrationService,
    private prom: PromService,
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

  incrementMessageCount(): void {
    this.messageCount++;
  }

  incrementParticipantCount(): void {
    this.participantCount++;
  }

  async collectMetrics(): Promise<GiveawayMetrics> {
    try {
      const chatCounts = await this.chatQueue.getJobCounts();
      const participantBufferSize = this.participantRegistration.getBufferSize();
      const now = Date.now();
      const elapsedSeconds = (now - this.lastCounterReset) / 1000;
      const messageProcessingRate = this.messageCount / elapsedSeconds;
      const participantRegistrationRate = this.participantCount / elapsedSeconds;

      this.messageCount = 0;
      this.participantCount = 0;
      this.lastCounterReset = now;

      let redisMemoryUsed: number | undefined;
      let redisConnectedClients: number | undefined;
      
      try {
        const redisInfo = await this.redisService.getClient().info('memory');
        const memoryMatch = redisInfo.match(/used_memory:(\d+)/);
        if (memoryMatch) {
          redisMemoryUsed = parseInt(memoryMatch[1], 10);
        }
        const maxMatch = redisInfo.match(/maxmemory:(\d+)/);
        const maxMemory = maxMatch ? parseInt(maxMatch[1], 10) : 0;
        const statsInfo = await this.redisService.getClient().info('stats');
        const evictedMatch = statsInfo.match(/evicted_keys:(\d+)/);
        const evictedKeys = evictedMatch ? parseInt(evictedMatch[1], 10) : 0;
        this.prom.setRedisStats(redisMemoryUsed ?? 0, maxMemory, evictedKeys);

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
        participantBufferSize,
        redisMemoryUsed,
        redisConnectedClients,
        messageProcessingRate,
        participantRegistrationRate,
      };

      this.lastMetrics = metrics;
      this.checkAlerts(metrics);

      return metrics;
    } catch (error) {
      console.error('Error collecting metrics:', error);
      throw error;
    }
  }

  getLastMetrics(): GiveawayMetrics | null {
    return this.lastMetrics;
  }

  getAdaptiveConfig(): PerformanceConfig {
    if (!this.lastMetrics) {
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
      batchSize = 100;
      batchInterval = 500;
      enableSampling = false;
      samplingRate = 1.0;
    } else if (messageRate < 1000 && queueBacklog < 5000) {
      batchSize = 500;
      batchInterval = 1000;
      enableSampling = false;
      samplingRate = 1.0;
    } else if (messageRate < 2000 && queueBacklog < 10000) {
      batchSize = 1000;
      batchInterval = 2000;
      enableSampling = false;
      samplingRate = 1.0;
    } else {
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

  private checkAlerts(metrics: GiveawayMetrics): void {
    const alerts: string[] = [];
    if (metrics.chatQueueWaiting > 10000) {
      alerts.push(`⚠️ Chat queue backlog: ${metrics.chatQueueWaiting} (> 10k)`);
    }

    if (metrics.chatQueueFailed > 100) {
      alerts.push(`❌ Chat queue failed jobs: ${metrics.chatQueueFailed}`);
    }

    if (metrics.messageProcessingRate > 5000) {
      alerts.push(`🚨 Very high message rate: ${metrics.messageProcessingRate.toFixed(0)} msg/sec`);
    }

    if (metrics.participantBufferSize > 5000) {
      alerts.push(`⚠️ Participant buffer size: ${metrics.participantBufferSize} (> 5k)`);
    }

    if (metrics.redisMemoryUsed && metrics.redisMemoryUsed > 1024 * 1024 * 1024) {
      const memoryMB = (metrics.redisMemoryUsed / (1024 * 1024)).toFixed(0);
      alerts.push(`⚠️ Redis memory usage: ${memoryMB} MB`);
    }

    if (alerts.length > 0) {
      console.warn('='.repeat(60));
      console.warn('GIVEAWAY METRICS ALERTS:');
      alerts.forEach((alert) => console.warn(alert));
      console.warn('='.repeat(60));
    }

    console.log(
      `Metrics: ${metrics.messageProcessingRate.toFixed(0)} msg/sec, ` +
      `${metrics.participantRegistrationRate.toFixed(0)} reg/sec, ` +
      `Queue: ${metrics.chatQueueWaiting}, ` +
      `Buffer: ${metrics.participantBufferSize}`,
    );
  }

  async getDetailedStats(): Promise<GiveawayDetailedStats> {
    const metrics = await this.collectMetrics();
    const config = this.getAdaptiveConfig();

    return {
      metrics,
      config,
      health: {
        chatQueueHealthy: metrics.chatQueueWaiting < 5000 && metrics.chatQueueFailed < 100,
        bufferHealthy: metrics.participantBufferSize < 2000,
        overallHealthy:
          metrics.chatQueueWaiting < 5000 &&
          metrics.participantBufferSize < 2000 &&
          metrics.chatQueueFailed < 100,
      },
      recommendations: this.getRecommendations(metrics),
    };
  }

  private getRecommendations(metrics: GiveawayMetrics): string[] {
    const recommendations: string[] = [];

    if (metrics.chatQueueWaiting > 5000) {
      recommendations.push('Consider increasing Bull concurrency for chat-messages queue');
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
