import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { GiveawayStatus } from '@prisma/client';

/**
 * Уменьшенный интервал recovery-проверки: после рестарта или пропуска
 * таймера через setTimeout истёкшие розыгрыши обрабатываются в пределах 5с,
 * а не 30с. Для реального ивента это разница между "почти мгновенно" и "заметно".
 */
const EXPIRED_CHECK_INTERVAL_MS = 5 * 1000;

/**
 * Единственная ответственность: хранение и запуск таймеров авто-завершения розыгрышей
 * и периодическая проверка истёкших по БД. Не содержит бизнес-логики завершения.
 */
@Injectable()
export class GiveawayTimerManager implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GiveawayTimerManager.name);
  private endTimeouts = new Map<string, NodeJS.Timeout>();
  private expiredCheckInterval: NodeJS.Timeout | null = null;
  private onExpired: ((giveawayId: string, streamerId: string) => Promise<void>) | null = null;

  constructor(private readonly prisma: PrismaService) {}

  setOnExpiredCallback(callback: (giveawayId: string, streamerId: string) => Promise<void>): void {
    this.onExpired = callback;
  }

  async onModuleInit(): Promise<void> {
    // Восстанавливаем in-memory таймеры для активных розыгрышей, у которых
    // endedAt ещё в будущем. Без этого после рестарта setTimeout'ы терялись
    // и ждали срабатывания 5-секундного recovery цикла.
    await this.rehydrateTimers();

    this.expiredCheckInterval = setInterval(
      () => this.checkExpiredGiveaways(),
      EXPIRED_CHECK_INTERVAL_MS,
    );
    this.logger.log('Giveaway timer manager started (expired check every 5s)');
  }

  /**
   * Перезапускает setTimeout для всех активных розыгрышей с будущим endedAt.
   * Вызывается на старте приложения.
   */
  private async rehydrateTimers(): Promise<void> {
    if (!this.onExpired) {
      // Колбэк ещё не установлен модулем giveaways — пропустим.
      // В текущей кодовой базе setOnExpiredCallback вызывается до bootstrap.listen.
      // Но если вдруг нет — recovery interval подхватит их.
      return;
    }
    const now = new Date();
    const pending = await this.prisma.giveaway.findMany({
      where: {
        status: GiveawayStatus.ACTIVE,
        endedAt: { not: null, gt: now },
      },
      select: { id: true, streamerId: true, endedAt: true },
    });

    const onExpired = this.onExpired;
    for (const g of pending) {
      if (!g.endedAt) continue;
      this.scheduleEnd(g.id, g.streamerId, g.endedAt, () => onExpired(g.id, g.streamerId));
    }

    if (pending.length > 0) {
      this.logger.log(`Rehydrated ${pending.length} giveaway timer(s) after startup`);
    }
  }

  onModuleDestroy(): void {
    if (this.expiredCheckInterval) {
      clearInterval(this.expiredCheckInterval);
      this.expiredCheckInterval = null;
    }
    this.endTimeouts.forEach((t) => clearTimeout(t));
    this.endTimeouts.clear();
    this.logger.log('GiveawayTimerManager: timers cleared');
  }

  /**
   * Запланировать авто-завершение розыгрыша в заданное время.
   */
  scheduleEnd(
    giveawayId: string,
    streamerId: string,
    endAt: Date,
    onFire: () => Promise<void>,
  ): void {
    this.cancel(giveawayId);
    const timeoutMs = endAt.getTime() - Date.now();
    if (timeoutMs <= 0) return;
    const timeoutId = setTimeout(() => {
      this.endTimeouts.delete(giveawayId);
      onFire().catch((err) => this.logger.warn(`Timer fire for ${giveawayId} failed: ${err}`));
    }, timeoutMs);
    this.endTimeouts.set(giveawayId, timeoutId);
  }

  cancel(giveawayId: string): void {
    const existing = this.endTimeouts.get(giveawayId);
    if (existing) {
      clearTimeout(existing);
      this.endTimeouts.delete(giveawayId);
    }
  }

  private async checkExpiredGiveaways(): Promise<void> {
    if (!this.onExpired) return;
    const now = new Date();
    const expired = await this.prisma.giveaway.findMany({
      where: {
        status: GiveawayStatus.ACTIVE,
        endedAt: { not: null, lt: now },
      },
      select: { id: true, streamerId: true },
    });
    for (const g of expired) {
      try {
        await this.onExpired(g.id, g.streamerId);
        this.logger.log(`Giveaway ${g.id} auto-ended (timer expired)`);
      } catch (err) {
        this.logger.warn(`Failed to auto-end giveaway ${g.id}: ${err}`);
      }
    }
  }
}
