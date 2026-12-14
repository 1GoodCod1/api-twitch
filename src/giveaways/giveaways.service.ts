import { normalizeLuckMode } from '../fairness/luck-balance.util.js';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  OnModuleInit,
  Logger,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { ParticipantsService } from '../participants/participants.service.js';
import { ParticipantRegistrationService } from '../participants/participant-registration.service.js';
import { SelectWinnerUseCase } from '../giveaway-winners/select-winner.use-case.js';
import { GiveawayTimerManager } from './giveaway-timer.manager.js';
import { RulesEngineService } from '../rules-engine/rules-engine.service.js';
import { FairnessService } from '../fairness/fairness.service.js';
import { CreateGiveawayDto, GiveawayRulesDto } from './dto/create-giveaway.dto.js';
import { UpdateGiveawayDto } from './dto/update-giveaway.dto.js';
import { ChannelPointsEventSubService } from '../channel-points/channel-points-eventsub.service.js';
import {
  normalizeEntryMode,
  readRewardIdFromSettings,
} from '../channel-points/channel-points.types.js';
import { ExtendGiveawayDto } from './dto/extend-giveaway.dto.js';
import { Giveaway, GiveawayRule, GiveawayStatus, Prisma } from '@prisma/client';

@Injectable()
export class GiveawaysService implements OnModuleInit {
  private readonly logger = new Logger(GiveawaysService.name);

  constructor(
    private prisma: PrismaService,
    private redisService: RedisService,
    private participantsService: ParticipantsService,
    private selectWinnerUseCase: SelectWinnerUseCase,
    private timerManager: GiveawayTimerManager,
    private rulesEngine: RulesEngineService,
    private channelPointsEventSub: ChannelPointsEventSubService,
    @Optional() private fairnessService?: FairnessService,
    @Optional() private participantRegistration?: ParticipantRegistrationService,
  ) {}

  onModuleInit(): void {
    this.timerManager.setOnExpiredCallback((id, streamerId) =>
      this.end(id, streamerId).then(() => {}),
    );
    void this.redisService.subscribe('stream:offline', (twitchChannelId) => {
      void this.endAllActiveForChannel(twitchChannelId).catch((err: unknown) =>
        this.logger.warn(
          `stream:offline handler: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    });
  }

  /**
   * Розыгрыш создан из Extension: в БД уже выставлены startedAt + endedAt —
   * регистрируем тот же in-memory таймер и recovery, что при обычном start().
   */
  registerScheduledEnd(giveawayId: string, streamerId: string, endedAt: Date): void {
    const delayMs = endedAt.getTime() - Date.now();
    if (delayMs <= 0) return;
    this.timerManager.cancel(giveawayId);
    this.timerManager.scheduleEnd(giveawayId, streamerId, endedAt, () =>
      this.end(giveawayId, streamerId).then(() => {}),
    );
    const lockKey = `giveaway:lock:${giveawayId}`;
    void this.redisService.expire(lockKey, Math.max(1, Math.ceil(delayMs / 1000)));
  }

  cancelScheduledEnd(giveawayId: string): void {
    this.timerManager.cancel(giveawayId);
  }

  async endAllActiveForChannel(twitchChannelId: string): Promise<void> {
    const streamer = await this.prisma.streamer.findUnique({ where: { twitchChannelId } });
    if (!streamer) return;
    const { ended } = await this.endAllActive(streamer.id);
    if (ended > 0) {
      this.logger.log(
        `stream.offline: завершено ${ended} розыгрышей для канала ${twitchChannelId}`,
      );
    }
  }

  async create(streamerId: string, createDto: CreateGiveawayDto): Promise<Giveaway> {
    this.assertChannelPointsSettings(createDto.settings, createDto.rules);
    const duration = createDto.duration ?? 0;
    const { rules: rulesDto, ...giveawayData } = createDto;
    // Баланс удачи: только известные режимы, мусор превращаем в «стандарт»
    if (giveawayData.settings && typeof giveawayData.settings === 'object') {
      const st = giveawayData.settings as Record<string, unknown>;
      if ('luckBalance' in st) {
        giveawayData.settings = {
          ...st,
          luckBalance: normalizeLuckMode(st.luckBalance, 'standard'),
        };
      }
    }
    const giveaway = await this.prisma.giveaway.create({
      data: {
        streamerId,
        ...giveawayData,
        duration,
        status: GiveawayStatus.PENDING,
      },
      include: {
        streamer: true,
        rules: true,
      },
    });

    if (rulesDto && Object.keys(rulesDto).length > 0) {
      await this.prisma.giveawayRule.create({
        data: {
          giveawayId: giveaway.id,
          streamerId,
          accountAgeDaysMin: rulesDto.accountAgeDaysMin ?? undefined,
          followWithinDays: rulesDto.followWithinDays ?? undefined,
          subOnly: rulesDto.subOnly ?? false,
          excludeVip: rulesDto.excludeVip ?? false,
          excludeMod: rulesDto.excludeMod ?? false,
          messagesMin: rulesDto.messagesMin ?? undefined,
          watchtimeMinMinutes: rulesDto.watchtimeMin ?? undefined,
          cooldownHours: rulesDto.cooldownHours ?? undefined,
          neverWonOnly: rulesDto.neverWonOnly ?? false,
        },
      });
      return this.findOne(giveaway.id);
    }

    return giveaway;
  }

  async findAll(streamerId?: string): Promise<Giveaway[]> {
    const where: Prisma.GiveawayWhereInput = streamerId ? { streamerId } : {};

    return this.prisma.giveaway.findMany({
      where,
      include: {
        streamer: {
          include: { user: true },
        },
        rules: true,
        _count: {
          select: {
            participants: true,
            winners: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  async findOne(id: string, streamerId?: string): Promise<Giveaway> {
    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id },
      include: {
        streamer: {
          include: { user: true },
        },
        rules: true,
        participants: {
          where: { isEligible: true },
          take: 100,
        },
        winners: true,
        _count: {
          select: { participants: true, winners: true },
        },
      },
    });

    if (!giveaway) {
      throw new NotFoundException(`Giveaway with ID ${id} not found`);
    }
    if (streamerId != null && giveaway.streamerId !== streamerId) {
      throw new ForbiddenException('You do not have access to this giveaway');
    }

    return giveaway;
  }

  async update(id: string, updateDto: UpdateGiveawayDto, streamerId: string): Promise<Giveaway> {
    const giveaway = await this.findOne(id, streamerId);

    if (giveaway.status === GiveawayStatus.ACTIVE) {
      throw new BadRequestException('Cannot update active giveaway');
    }

    if (updateDto.settings !== undefined || updateDto.rules !== undefined) {
      const mergedSettings = {
        ...((giveaway.settings as Record<string, unknown> | null) ?? {}),
        ...(typeof updateDto.settings === 'object' && updateDto.settings !== null
          ? (updateDto.settings as Record<string, unknown>)
          : {}),
      };
      const rulesFromGiveaway = (giveaway as { rules?: GiveawayRule | null }).rules;
      const mergedRules =
        updateDto.rules ??
        (rulesFromGiveaway
          ? ({
              accountAgeDaysMin: rulesFromGiveaway.accountAgeDaysMin ?? undefined,
              followWithinDays: rulesFromGiveaway.followWithinDays ?? undefined,
              subOnly: rulesFromGiveaway.subOnly,
              excludeVip: rulesFromGiveaway.excludeVip,
              excludeMod: rulesFromGiveaway.excludeMod,
              messagesMin: rulesFromGiveaway.messagesMin ?? undefined,
            } satisfies GiveawayRulesDto)
          : undefined);
      this.assertChannelPointsSettings(mergedSettings, mergedRules);
    }

    const { rules: rulesDto, ...data } = updateDto;
    await this.prisma.giveaway.update({
      where: { id },
      data,
      include: { streamer: true, rules: true },
    });

    if (rulesDto !== undefined) {
      const existing = await this.prisma.giveawayRule.findUnique({
        where: { giveawayId: id },
      });
      const ruleData = {
        accountAgeDaysMin: rulesDto.accountAgeDaysMin ?? undefined,
        followWithinDays: rulesDto.followWithinDays ?? undefined,
        subOnly: rulesDto.subOnly ?? false,
        excludeVip: rulesDto.excludeVip ?? false,
        excludeMod: rulesDto.excludeMod ?? false,
        messagesMin: rulesDto.messagesMin ?? undefined,
        watchtimeMinMinutes: rulesDto.watchtimeMin ?? null,
        cooldownHours: rulesDto.cooldownHours ?? null,
        neverWonOnly: rulesDto.neverWonOnly ?? false,
      };
      if (existing) {
        await this.prisma.giveawayRule.update({
          where: { id: existing.id },
          data: ruleData,
        });
      } else {
        await this.prisma.giveawayRule.create({
          data: {
            giveawayId: id,
            streamerId: giveaway.streamerId,
            ...ruleData,
          },
        });
      }
      // Сбрасываем закэшированные результаты eligibility — иначе пользователи, получившие
      // отказ по старым правилам, не попадут под новые (cache TTL = 1 час).
      await this.rulesEngine.invalidateRulesCache(id);
    }

    return this.findOne(id);
  }

  async start(id: string, streamerId: string): Promise<Giveaway> {
    const giveaway = await this.findOne(id, streamerId);

    if (giveaway.status !== GiveawayStatus.PENDING) {
      throw new BadRequestException('Giveaway must be in PENDING status to start');
    }

    // Streamer-level lock: prevents two concurrent starts for different giveaways
    // of the same streamer both passing the activeCount < 2 check simultaneously.
    const streamerLockKey = `giveaway:streamer:start:lock:${streamerId}`;
    const streamerLockAcquired = await this.redisService.setnx(streamerLockKey, id);
    if (!streamerLockAcquired) {
      throw new BadRequestException(
        'Другой розыгрыш запускается прямо сейчас, попробуйте через секунду',
      );
    }
    await this.redisService.expire(streamerLockKey, 15);

    try {
      const activeCount = await this.prisma.giveaway.count({
        where: { streamerId, status: GiveawayStatus.ACTIVE },
      });
      if (activeCount >= 2) {
        throw new BadRequestException('Максимум 2 активных розыгрыша одновременно');
      }

      const lockKey = `giveaway:lock:${id}`;
      const lockAcquired = await this.redisService.setnx(lockKey, 'true');
      if (!lockAcquired) {
        throw new BadRequestException('Giveaway is already starting');
      }

      const startedAt = new Date();
      const withTimer = (giveaway.duration ?? 0) > 0;
      let endedAt: Date | null = null;
      if (withTimer) {
        endedAt = new Date(startedAt);
        endedAt.setMinutes(endedAt.getMinutes() + giveaway.duration);
      }

      const updated = await this.prisma.giveaway.update({
        where: { id },
        data: {
          status: GiveawayStatus.ACTIVE,
          startedAt,
          ...(endedAt && { endedAt }),
        },
        include: { streamer: true },
      });

      await this.fairnessService
        ?.ensureStreamerSession(id)
        .catch((err: unknown) =>
          this.logger.warn(
            `Fairness init failed for ${id}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );

      await this.redisService.expire(lockKey, withTimer ? giveaway.duration! * 60 : 24 * 60 * 60);
      await this.redisService.publish(
        'giveaway:events',
        JSON.stringify({
          event: 'giveaway-started',
          giveawayId: id,
          streamerId: updated.streamerId,
          channelId: updated.streamer.twitchChannelId,
          channelLogin: updated.streamer.twitchUsername?.toLowerCase() || '',
        }),
      );

      const st = (updated.settings as Record<string, unknown> | null) ?? {};
      if (normalizeEntryMode(st.entryMode) === 'channel_points') {
        void this.channelPointsEventSub
          .ensurePointsRedemptionSubscription(updated.streamerId)
          .catch((err: unknown) =>
            this.logger.warn(
              `EventSub channel points: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
      }

      const rulesRow = await this.prisma.giveawayRule.findUnique({
        where: { giveawayId: id },
      });
      if (rulesRow?.subOnly) {
        void this.rulesEngine
          .prefetchSubscriberSetForChannel(
            updated.streamer.twitchChannelId,
            updated.streamer.accessToken,
          )
          .catch((err: unknown) =>
            this.logger.warn(
              `prefetchSubscriberSetForChannel failed: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
      }

      void this.channelPointsEventSub
        .ensureStreamOfflineSubscription?.(updated.streamerId)
        ?.catch((err: unknown) =>
          this.logger.warn(
            `EventSub stream.offline: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );

      if (withTimer && endedAt) {
        this.timerManager.scheduleEnd(id, streamerId, endedAt, () =>
          this.end(id, streamerId).then(() => {}),
        );
      }

      return updated;
    } finally {
      await this.redisService.getClient?.()?.del(streamerLockKey);
    }
  }

  /** Завершить все активные розыгрыши стримера (при выходе — очистка пулов участников и т.д.). */
  async endAllActive(streamerId: string): Promise<{ ended: number }> {
    const active = await this.prisma.giveaway.findMany({
      where: { streamerId, status: GiveawayStatus.ACTIVE },
      select: { id: true },
    });
    let ended = 0;
    for (const g of active) {
      try {
        await this.end(g.id, streamerId);
        ended++;
      } catch (err) {
        this.logger.warn(`endAllActive: failed to end giveaway ${g.id}: ${err}`);
      }
    }
    return { ended };
  }

  async end(id: string, streamerId: string): Promise<Giveaway> {
    const giveaway = await this.findOne(id, streamerId);

    if (giveaway.status !== GiveawayStatus.ACTIVE) {
      throw new BadRequestException('Giveaway is not active');
    }

    this.timerManager.cancel(id);

    const lockKey = `giveaway:lock:${id}`;
    const lockAcquired = await this.redisService.setnx(`${lockKey}:ending`, 'true');
    if (!lockAcquired) {
      throw new BadRequestException('Giveaway is already ending');
    }
    // Ensure the lock always expires so a crashed process can't block future end() calls
    await this.redisService.expire(`${lockKey}:ending`, 60);

    const updated = await this.prisma.giveaway.update({
      where: { id },
      data: {
        status: GiveawayStatus.ENDED,
        endedAt: new Date(),
      },
      include: { streamer: true },
    });

    await this.redisService.publish(
      'giveaway:events',
      JSON.stringify({
        event: 'giveaway-ended',
        giveawayId: id,
        streamerId: updated.streamerId,
      }),
    );

    await this.participantRegistration?.forceFlush().catch(() => {});

    const existingWinner = await this.prisma.winner.findFirst({
      where: { giveawayId: id, status: 'WON' },
    });
    if (!existingWinner) {
      await this.selectWinner(id);
    }

    await this.fairnessService?.finalizeStreamerSession(id, 'ENDED').catch(() => {});
    if (typeof this.participantsService.clearRedisByGiveawayId === 'function') {
      await this.participantsService.clearRedisByGiveawayId(id);
    } else {
      await this.participantsService.clearByGiveawayId(id);
    }

    return updated;
  }

  /** Продлить розыгрыш с таймером: добавить минуты к времени окончания и перезапустить таймер. */
  async extend(id: string, streamerId: string, dto: ExtendGiveawayDto): Promise<Giveaway> {
    const giveaway = await this.findOne(id, streamerId);

    if (giveaway.status !== GiveawayStatus.ACTIVE) {
      throw new BadRequestException('Можно продлить только активный розыгрыш');
    }
    if (!giveaway.startedAt || !giveaway.endedAt) {
      throw new BadRequestException('У розыгрыша нет таймера');
    }

    const additionalMinutes = Math.max(
      1,
      Math.min(120, Math.floor(Number(dto.additionalMinutes) || 0)),
    );
    if (additionalMinutes < 1) {
      throw new BadRequestException('Укажите число минут от 1 до 120');
    }

    const currentEndedAt = new Date(giveaway.endedAt);
    const newEndedAt = new Date(currentEndedAt);
    newEndedAt.setMinutes(newEndedAt.getMinutes() + additionalMinutes);

    const startedAt = new Date(giveaway.startedAt);
    const newDurationMinutes = Math.round(
      (newEndedAt.getTime() - startedAt.getTime()) / (60 * 1000),
    );

    this.timerManager.cancel(id);

    const updated = await this.prisma.giveaway.update({
      where: { id },
      data: {
        endedAt: newEndedAt,
        duration: newDurationMinutes,
      },
      include: { streamer: true },
    });

    const lockKey = `giveaway:lock:${id}`;
    const remainingSeconds = Math.max(1, Math.round((newEndedAt.getTime() - Date.now()) / 1000));
    await this.redisService.expire(lockKey, remainingSeconds);

    const timeoutMs = newEndedAt.getTime() - Date.now();
    if (timeoutMs > 0) {
      this.timerManager.scheduleEnd(id, streamerId, newEndedAt, () =>
        this.end(id, streamerId).then(() => {}),
      );
    }

    return updated;
  }

  async cancel(id: string, streamerId: string): Promise<Giveaway> {
    const giveaway = await this.findOne(id, streamerId);

    if (giveaway.status === GiveawayStatus.ENDED) {
      throw new BadRequestException('Cannot cancel ended giveaway');
    }

    await this.participantRegistration?.forceFlush().catch(() => {});
    await this.fairnessService?.finalizeStreamerSession(id, 'CANCELLED').catch(() => {});

    return this.prisma.giveaway.update({
      where: { id },
      data: {
        status: GiveawayStatus.CANCELLED,
        endedAt: new Date(),
      },
    });
  }

  private async selectWinner(giveawayId: string): Promise<void> {
    await this.selectWinnerUseCase.run(giveawayId);
  }

  /** Выбрать победителя без завершения розыгрыша (для реролла и продолжения набора участников). */
  async selectWinnerOnly(id: string, streamerId: string): Promise<Giveaway> {
    const giveaway = await this.findOne(id, streamerId);
    if (giveaway.status !== GiveawayStatus.ACTIVE) {
      throw new BadRequestException('Giveaway must be active to select a winner');
    }
    await this.selectWinner(id);
    return this.findOne(id);
  }

  async selectNewWinnerAfterReroll(giveawayId: string): Promise<void> {
    return this.selectWinner(giveawayId);
  }

  async delete(id: string, streamerId: string): Promise<void> {
    const giveaway = await this.prisma.giveaway.findUnique({
      where: { id },
      include: {
        streamer: true,
        _count: { select: { winners: true } },
      },
    });

    if (!giveaway) {
      throw new NotFoundException(`Giveaway with ID ${id} not found`);
    }
    if (giveaway.streamerId !== streamerId) {
      throw new ForbiddenException('You do not have access to this giveaway');
    }

    if (giveaway.status === GiveawayStatus.ENDED) {
      throw new BadRequestException('Нельзя удалить завершённый розыгрыш');
    }

    if (giveaway._count.winners > 0) {
      throw new BadRequestException(
        'Нельзя удалить розыгрыш, по которому уже выбран победитель. Завершите розыгрыш кнопкой «Завершить».',
      );
    }

    this.timerManager.cancel(id);

    if (giveaway.status === GiveawayStatus.ACTIVE) {
      await this.redisService.publish(
        'giveaway:events',
        JSON.stringify({
          event: 'giveaway-ended',
          giveawayId: id,
          streamerId: giveaway.streamerId,
        }),
      );
    }

    await this.rulesEngine.invalidateRulesCache(id).catch(() => {});

    const redis = this.redisService.getClient();
    await redis.del(`giveaway:lock:${id}`, `giveaway:lock:${id}:ending`);

    await this.prisma.giveaway.delete({
      where: { id },
    });
  }

  async restart(id: string, streamerId: string): Promise<Giveaway> {
    const giveaway = await this.findOne(id);
    if (giveaway.streamerId !== streamerId) {
      throw new BadRequestException('Giveaway does not belong to you');
    }
    if (giveaway.status !== GiveawayStatus.ACTIVE) {
      throw new BadRequestException('Only active giveaway can be restarted');
    }
    const streamer = await this.prisma.streamer.findUnique({
      where: { id: giveaway.streamerId },
      select: { twitchChannelId: true },
    });
    await this.participantsService.clearByGiveawayId(id);
    await this.fairnessService?.resetStreamerSessionOnRestart(id).catch(() => {});
    await this.redisService.publish(
      'giveaway:events',
      JSON.stringify({
        event: 'giveaway-restarted',
        giveawayId: id,
        channelId: streamer?.twitchChannelId ?? '',
      }),
    );
    return this.findOne(id);
  }

  private assertChannelPointsSettings(settings: unknown, rules?: GiveawayRulesDto): void {
    const s =
      settings && typeof settings === 'object' ? (settings as Record<string, unknown>) : null;
    if (!s || normalizeEntryMode(s.entryMode) !== 'channel_points') return;
    if (!readRewardIdFromSettings(s)) {
      throw new BadRequestException(
        'Для режима «Баллы канала» укажите ID кастомной награды (Twitch → Панель создателя → Награды канала → награда → ID в URL).',
      );
    }
    if (this.rulesBlockChannelPoints(rules)) {
      throw new BadRequestException(
        'Режим баллов канала несовместим с дополнительными правилами чата — снимите их или выберите вход через чат.',
      );
    }
  }

  private rulesBlockChannelPoints(rules?: GiveawayRulesDto): boolean {
    if (!rules) return false;
    return (
      rules.followWithinDays != null ||
      rules.accountAgeDaysMin != null ||
      rules.subOnly === true ||
      rules.excludeVip === true ||
      rules.excludeMod === true ||
      rules.neverWonOnly === true ||
      rules.messagesMin != null
    );
  }
}
