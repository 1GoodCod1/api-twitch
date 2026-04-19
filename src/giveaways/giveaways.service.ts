import { Injectable, NotFoundException, BadRequestException, ForbiddenException, OnModuleInit, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { ParticipantsService } from '../participants/participants.service.js';
import { SelectWinnerUseCase } from '../giveaway-winners/select-winner.use-case.js';
import { GiveawayTimerManager } from './giveaway-timer.manager.js';
import { RulesEngineService } from '../rules-engine/rules-engine.service.js';
import { CreateGiveawayDto } from './dto/create-giveaway.dto.js';
import { UpdateGiveawayDto } from './dto/update-giveaway.dto.js';
import { ExtendGiveawayDto } from './dto/extend-giveaway.dto.js';
import { Giveaway, GiveawayStatus, Prisma } from '@prisma/client';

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
  ) {}

  onModuleInit(): void {
    this.timerManager.setOnExpiredCallback((id, streamerId) =>
      this.end(id, streamerId).then(() => {}),
    );
  }

  async create(streamerId: string, createDto: CreateGiveawayDto): Promise<Giveaway> {
    const duration = createDto.duration ?? 0;
    const { rules: rulesDto, ...giveawayData } = createDto;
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
    }

    return this.findOne(id);
  }

  async start(id: string, streamerId: string): Promise<Giveaway> {
    const giveaway = await this.findOne(id, streamerId);

    if (giveaway.status !== GiveawayStatus.PENDING) {
      throw new BadRequestException('Giveaway must be in PENDING status to start');
    }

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

    const rulesRow = await this.prisma.giveawayRule.findUnique({
      where: { giveawayId: id },
    });
    if (rulesRow?.subOnly) {
      void this.rulesEngine
        .prefetchSubscriberSetForChannel(updated.streamer.twitchChannelId, updated.streamer.accessToken)
        .catch((err: unknown) =>
          this.logger.warn(
            `prefetchSubscriberSetForChannel failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }

    if (withTimer && endedAt) {
      this.timerManager.scheduleEnd(id, streamerId, endedAt, () =>
        this.end(id, streamerId).then(() => {}),
      );
    }

    return updated;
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
    const existingWinner = await this.prisma.winner.findFirst({
      where: { giveawayId: id, status: 'WON' },
    });
    if (!existingWinner) {
      await this.selectWinner(id);
    }
    await this.participantsService.clearByGiveawayId(id);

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

    const additionalMinutes = Math.max(1, Math.min(120, Math.floor(Number(dto.additionalMinutes) || 0)));
    if (additionalMinutes < 1) {
      throw new BadRequestException('Укажите число минут от 1 до 120');
    }

    const currentEndedAt = new Date(giveaway.endedAt);
    const newEndedAt = new Date(currentEndedAt);
    newEndedAt.setMinutes(newEndedAt.getMinutes() + additionalMinutes);

    const startedAt = new Date(giveaway.startedAt);
    const newDurationMinutes = Math.round((newEndedAt.getTime() - startedAt.getTime()) / (60 * 1000));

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
    await this.findOne(id, streamerId);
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
}
