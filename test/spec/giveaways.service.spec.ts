import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { GiveawaysService } from '../../src/giveaways/giveaways.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { RedisService } from '../../src/redis/redis.service.js';
import { ParticipantsService } from '../../src/participants/participants.service.js';
import { SelectWinnerUseCase } from '../../src/giveaway-winners/select-winner.use-case.js';
import { GiveawayTimerManager } from '../../src/giveaways/giveaway-timer.manager.js';
import { RulesEngineService } from '../../src/rules-engine/rules-engine.service.js';
import { ChannelPointsEventSubService } from '../../src/channel-points/channel-points-eventsub.service.js';
import { Giveaway, GiveawayStatus } from '@prisma/client';

describe('GiveawaysService', () => {
  let service: GiveawaysService;
  let prisma: PrismaService;
  let redis: RedisService;
  let selectWinnerUseCase: SelectWinnerUseCase;
  let rulesEngine: { prefetchSubscriberSetForChannel: jest.Mock };

  const streamerId = 'streamer-1';
  const giveawayId = 'giveaway-1';
  const mockGiveaway: Giveaway = {
    id: giveawayId,
    streamerId,
    type: 'CHAT',
    title: 'Test Giveaway',
    description: null,
    duration: 10,
    status: GiveawayStatus.PENDING,
    winnersCount: 1,
    startedAt: null,
    endedAt: null,
    winnerSelectedAt: null,
    settings: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockGiveawayActive: Giveaway = {
    ...mockGiveaway,
    status: GiveawayStatus.ACTIVE,
    startedAt: new Date(),
    endedAt: new Date(Date.now() + 10 * 60 * 1000),
  };

  beforeEach(async () => {
    const mockTimerManager = {
      setOnExpiredCallback: jest.fn(),
      scheduleEnd: jest.fn(),
      cancel: jest.fn(),
    };

    const mockPrisma = {
      giveaway: {
        create: jest.fn().mockResolvedValue(mockGiveaway),
        findUnique: jest.fn().mockResolvedValue({ ...mockGiveaway, streamer: {}, rules: null }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockResolvedValue(mockGiveaway),
        delete: jest.fn().mockResolvedValue(mockGiveaway),
      },
      giveawayRule: {
        create: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    const mockRedis = {
      setnx: jest.fn().mockResolvedValue(1),
      publish: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(1),
    };

    const mockParticipants = {
      clearByGiveawayId: jest.fn().mockResolvedValue(0),
    };

    const mockSelectWinner = {
      run: jest.fn().mockResolvedValue(undefined),
    };

    const mockRulesEngine = {
      prefetchSubscriberSetForChannel: jest.fn().mockResolvedValue(undefined),
    };

    const mockChannelPointsEventSub = {
      ensurePointsRedemptionSubscription: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GiveawaysService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: RedisService, useValue: mockRedis },
        { provide: ParticipantsService, useValue: mockParticipants },
        { provide: SelectWinnerUseCase, useValue: mockSelectWinner },
        { provide: GiveawayTimerManager, useValue: mockTimerManager },
        { provide: RulesEngineService, useValue: mockRulesEngine },
        { provide: ChannelPointsEventSubService, useValue: mockChannelPointsEventSub },
      ],
    }).compile();

    service = module.get<GiveawaysService>(GiveawaysService);
    prisma = module.get<PrismaService>(PrismaService);
    redis = module.get<RedisService>(RedisService);
    selectWinnerUseCase = module.get<SelectWinnerUseCase>(SelectWinnerUseCase);
    rulesEngine = module.get(RulesEngineService) as {
      prefetchSubscriberSetForChannel: jest.Mock;
    };
    jest.clearAllMocks();
  });

  describe('create', () => {
    it('создаёт розыгрыш с параметрами по умолчанию', async () => {
      const dto = {
        title: 'Test',
        type: 'CHAT' as const,
        duration: 5,
      };

      const result = await service.create(streamerId, dto);

      expect(result).toEqual(mockGiveaway);
      expect(prisma.giveaway.create).toHaveBeenCalledWith({
        data: {
          streamerId,
          title: dto.title,
          type: dto.type,
          duration: 5,
          status: GiveawayStatus.PENDING,
        },
        include: { streamer: true, rules: true },
      });
    });

    it('создаёт розыгрыш с правилами при переданном rules', async () => {
      const dto = {
        title: 'Sub Only',
        type: 'SUB' as const,
        duration: 0,
        rules: {
          subOnly: true,
          excludeVip: true,
          accountAgeDaysMin: 7,
        },
      };

      (prisma.giveaway.create as jest.Mock).mockResolvedValue({
        ...mockGiveaway,
        id: giveawayId,
      });
      (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue({
        ...mockGiveaway,
        streamer: {},
        rules: {},
      });

      await service.create(streamerId, dto);

      expect(prisma.giveawayRule.create).toHaveBeenCalledWith({
        data: {
          giveawayId,
          streamerId,
          subOnly: true,
          excludeVip: true,
          accountAgeDaysMin: 7,
          excludeMod: false,
          followWithinDays: undefined,
          messagesMin: undefined,
          neverWonOnly: false,
        },
      });
    });
  });

  describe('start', () => {
    it('не стартует если уже не PENDING', async () => {
      (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue({
        ...mockGiveaway,
        status: GiveawayStatus.ACTIVE,
        streamer: {},
        rules: null,
      });

      await expect(service.start(giveawayId, streamerId)).rejects.toThrow(BadRequestException);
      expect(prisma.giveaway.update).not.toHaveBeenCalled();
    });

    it('не разрешает больше 2 активных розыгрышей', async () => {
      (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue({
        ...mockGiveaway,
        streamer: { twitchChannelId: 'ch1', twitchUsername: 'u' },
        rules: null,
      });
      (prisma.giveaway.count as jest.Mock).mockResolvedValue(2);

      await expect(service.start(giveawayId, streamerId)).rejects.toThrow(BadRequestException);
    });

    it('публикует giveaway-started и обновляет статус', async () => {
      (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue({
        ...mockGiveaway,
        streamer: { twitchChannelId: 'ch1', twitchUsername: 'u' },
        rules: null,
      });
      (prisma.giveaway.count as jest.Mock).mockResolvedValue(0);
      (prisma.giveaway.update as jest.Mock).mockResolvedValue({
        ...mockGiveawayActive,
        streamer: { twitchChannelId: 'ch1' },
      });

      await service.start(giveawayId, streamerId);

      expect(redis.publish).toHaveBeenCalledWith(
        'giveaway:events',
        expect.stringContaining('giveaway-started'),
      );
      expect(prisma.giveaway.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: giveawayId },
          data: expect.objectContaining({ status: GiveawayStatus.ACTIVE }),
        }),
      );
    });

    it('при subOnly запускает prefetch списка подписчиков в Redis', async () => {
      (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue({
        ...mockGiveaway,
        streamer: {
          twitchChannelId: 'ch1',
          twitchUsername: 'u',
          accessToken: 'oauth-token',
        },
        rules: { subOnly: true },
      });
      (prisma.giveawayRule.findUnique as jest.Mock).mockResolvedValue({ subOnly: true });
      (prisma.giveaway.count as jest.Mock).mockResolvedValue(0);
      (prisma.giveaway.update as jest.Mock).mockResolvedValue({
        ...mockGiveawayActive,
        streamer: {
          twitchChannelId: 'ch1',
          twitchUsername: 'u',
          accessToken: 'oauth-token',
        },
      });

      await service.start(giveawayId, streamerId);

      expect(rulesEngine.prefetchSubscriberSetForChannel).toHaveBeenCalledWith(
        'ch1',
        'oauth-token',
      );
    });
  });

  describe('selectWinnerOnly', () => {
    it('требует ACTIVE статус', async () => {
      (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue({
        ...mockGiveaway,
        status: GiveawayStatus.ENDED,
        streamer: {},
        rules: null,
      });

      await expect(service.selectWinnerOnly(giveawayId, streamerId)).rejects.toThrow(
        BadRequestException,
      );
      expect(selectWinnerUseCase.run).not.toHaveBeenCalled();
    });

    it('вызывает SelectWinnerUseCase и возвращает обновлённый розыгрыш', async () => {
      (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue({
        ...mockGiveawayActive,
        streamer: {},
        rules: null,
      });

      await service.selectWinnerOnly(giveawayId, streamerId);

      expect(selectWinnerUseCase.run).toHaveBeenCalledWith(giveawayId);
    });
  });

  describe('findOne', () => {
    it('выбрасывает NotFoundException если не найден', async () => {
      (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue(null);

      await expect(service.findOne('unknown')).rejects.toThrow(NotFoundException);
    });

    it('выбрасывает ForbiddenException при неверном streamerId', async () => {
      (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue({
        ...mockGiveaway,
        streamerId: 'other-streamer',
        streamer: {},
        rules: null,
      });

      await expect(service.findOne(giveawayId, streamerId)).rejects.toThrow(ForbiddenException);
    });
  });
});
