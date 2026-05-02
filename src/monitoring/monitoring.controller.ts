import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { GiveawayMetricsService, type GiveawayMetrics } from './giveaway-metrics.service.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';

/**
 * Контроллер для мониторинга производительности системы.
 * JSON-эндпоинты защищены JwtAuthGuard, /metrics/prom — Prometheus scrape
 * (должен быть доступен монитору, защищается на уровне сети / reverse proxy).
 */
@Controller('monitoring')
export class MonitoringController {
  constructor(private metricsService: GiveawayMetricsService) {}

  /**
   * GET /monitoring/metrics/prom
   * Prometheus exposition format. Без JwtAuthGuard — закрывается на уровне nginx/firewall.
   * Содержит те же показатели что и /monitoring/metrics, но в плоском формате.
   */
  @Get('metrics/prom')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async getPrometheusMetrics(): Promise<string> {
    const m = await this.metricsService.collectMetrics();
    return formatPrometheusMetrics(m);
  }

  /**
   * GET /monitoring/metrics
   * Получить текущие метрики системы
   */
  @Get('metrics')
  @UseGuards(JwtAuthGuard)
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
  @UseGuards(JwtAuthGuard)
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
  @UseGuards(JwtAuthGuard)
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
  @UseGuards(JwtAuthGuard)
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

/**
 * Форматирует метрики в Prometheus exposition format (text/plain v0.0.4).
 * Гейджи используем для мгновенных значений, счётчики — только если они монотонно растут.
 * Здесь все наши метрики мгновенные → gauge.
 */
function formatPrometheusMetrics(m: GiveawayMetrics): string {
  const lines: string[] = [];
  const g = (name: string, help: string, value: number | undefined) => {
    if (value == null || Number.isNaN(value)) return;
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} gauge`);
    lines.push(`${name} ${value}`);
  };

  g('giveaway_chat_queue_waiting', 'Chat messages queue waiting jobs', m.chatQueueWaiting);
  g('giveaway_chat_queue_active', 'Chat messages queue active jobs', m.chatQueueActive);
  g('giveaway_chat_queue_delayed', 'Chat messages queue delayed jobs', m.chatQueueDelayed);
  g('giveaway_chat_queue_failed', 'Chat messages queue failed jobs', m.chatQueueFailed);
  g('giveaway_validation_queue_waiting', 'Validation queue waiting jobs', m.validationQueueWaiting);
  g('giveaway_validation_queue_active', 'Validation queue active jobs', m.validationQueueActive);
  g('giveaway_validation_queue_delayed', 'Validation queue delayed jobs', m.validationQueueDelayed);
  g('giveaway_validation_queue_failed', 'Validation queue failed jobs', m.validationQueueFailed);
  g('giveaway_participant_buffer_size', 'Participant DB write buffer size', m.participantBufferSize);
  g('giveaway_message_processing_rate', 'Chat messages processed per second', m.messageProcessingRate);
  g('giveaway_participant_registration_rate', 'Participants registered per second', m.participantRegistrationRate);
  g('giveaway_redis_memory_bytes', 'Redis used_memory in bytes', m.redisMemoryUsed);
  g('giveaway_redis_connected_clients', 'Redis connected clients', m.redisConnectedClients);

  return lines.join('\n') + '\n';
}
