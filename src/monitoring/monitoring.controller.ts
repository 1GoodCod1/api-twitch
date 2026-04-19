import { Controller, Get, UseGuards } from '@nestjs/common';
import { GiveawayMetricsService } from './giveaway-metrics.service.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';

/**
 * Контроллер для мониторинга производительности системы
 * Доступен только авторизованным пользователям
 */
@Controller('monitoring')
@UseGuards(JwtAuthGuard)
export class MonitoringController {
  constructor(private metricsService: GiveawayMetricsService) {}

  /**
   * GET /monitoring/metrics
   * Получить текущие метрики системы
   */
  @Get('metrics')
  async getMetrics() {
    const metrics = await this.metricsService.collectMetrics();
    return {
      success: true,
      data: metrics,
    };
  }

  /**
   * GET /monitoring/stats
   * Получить детальную статистику с рекомендациями
   */
  @Get('stats')
  async getDetailedStats() {
    const stats = await this.metricsService.getDetailedStats();
    return {
      success: true,
      data: stats,
    };
  }

  /**
   * GET /monitoring/config
   * Получить адаптивную конфигурацию на основе текущей нагрузки
   */
  @Get('config')
  getAdaptiveConfig() {
    const config = this.metricsService.getAdaptiveConfig();
    return {
      success: true,
      data: config,
    };
  }

  /**
   * GET /monitoring/health
   * Health check endpoint
   */
  @Get('health')
  async getHealth() {
    const lastMetrics = this.metricsService.getLastMetrics();
    
    if (!lastMetrics) {
      return {
        success: true,
        healthy: true,
        message: 'Metrics not yet collected',
      };
    }

    const healthy =
      lastMetrics.chatQueueWaiting < 5000 &&
      lastMetrics.validationQueueWaiting < 2000 &&
      lastMetrics.participantBufferSize < 2000 &&
      lastMetrics.chatQueueFailed < 100;

    return {
      success: true,
      healthy,
      metrics: {
        chatQueueWaiting: lastMetrics.chatQueueWaiting,
        validationQueueWaiting: lastMetrics.validationQueueWaiting,
        participantBufferSize: lastMetrics.participantBufferSize,
        messageProcessingRate: lastMetrics.messageProcessingRate,
      },
    };
  }
}
