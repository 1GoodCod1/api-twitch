import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SelectWinnerUseCase } from '../../src/giveaway-winners/select-winner.use-case.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { RedisService } from '../../src/redis/redis.service.js';
import { WinnersService } from '../../src/winners/winners.service.js';
import { Giveaway, Participant, Winner } from '@prisma/client';

describe('SelectWinnerUseCase', () => {
  let useCase: SelectWinnerUseCase;
  let prisma: PrismaService;
  let winnersService: WinnersService;
  let redis: RedisService;

  const giveawayId = 'giveaway-1';
  const streamerId = 'streamer-1';
  const mockGiveaway: Giveaway = {
    id: giveawayId,
    streamerId,
    type: 'CHAT',
    title: 'Test',
    description: null,
    duration: 10,
    status: 'ACTIVE',
    winnersCount: 1,
    startedAt: new Date(),
    endedAt: null,
    winnerSelectedAt: null,
    settings: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockParticipant: Participant = {
    id: 'p1',
    giveawayId,
    userId: 'user-1',
    twitchUserId: 'tw-1',
    twitchUsername: 'winner_user',
    entryMessage: null,
    entryTimestamp: new Date(),
    isEligible: true,
    entryWeight: 1,
    pendingEligibility: false,
    rejectionReason: null,
    createdAt: new Date(),
  };

  const mockWinner: Winner = {
    id: 'winner-1',
    giveawayId,
    userId: 'user-1',
    streamerId,
    twitchUserId: 'tw-1',
    twitchUsername: 'winner_user',
    status: 'WON',
    wonAt: new Date(),
    cooldownUntil: null,
    rerolledAt: null,
    rerollReason: null,
    blockedAt: null,
    responseTimeout: null,
    winnerToken: 'token-1',
    responseMessage: null,
    respondedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const pickRow = {
    userId: mockParticipant.userId,
    twitchUserId: mockParticipant.twitchUserId,
    twitchUsername: mockParticipant.twitchUsername,
  };

  beforeEach(async () => {
    const mockPrisma = {
      giveaway: {
        findUnique: jest.fn().mockResolvedValue({ ...mockGiveaway, streamer: {} }),
        update: jest.fn().mockResolvedValue(mockGiveaway),
      },
      $queryRaw: jest.fn(),
      winner: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const mockWinnersService = {
      create: jest.fn().mockResolvedValue(mockWinner),
    };

    const mockRedis = {
      publish: jest.fn().mockResolvedValue(1),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SelectWinnerUseCase,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: RedisService, useValue: mockRedis },
        { provide: WinnersService, useValue: mockWinnersService },
      ],
    }).compile();

    useCase = module.get<SelectWinnerUseCase>(SelectWinnerUseCase);
    prisma = module.get<PrismaService>(PrismaService);
    winnersService = module.get<WinnersService>(WinnersService);
    redis = module.get<RedisService>(RedisService);
    jest.clearAllMocks();
  });

  it('должен выбросить BadRequest если розыгрыш не найден', async () => {
    (prisma.giveaway.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(useCase.run('nonexistent')).rejects.toThrow(BadRequestException);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('должен выбрать победителя из пула eligible (сырой SQL)', async () => {
    (prisma.winner.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.$queryRaw as jest.Mock).mockResolvedValueOnce([pickRow]);

    await useCase.run(giveawayId);

    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(winnersService.create).toHaveBeenCalledWith({
      giveawayId,
      userId: mockParticipant.userId,
      streamerId,
      twitchUserId: mockParticipant.twitchUserId,
      twitchUsername: mockParticipant.twitchUsername,
    });
    expect(prisma.giveaway.update).toHaveBeenCalledWith({
      where: { id: giveawayId },
      data: { winnerSelectedAt: expect.any(Date) },
    });
    expect(redis.publish).toHaveBeenCalledWith(
      'giveaway:*',
      expect.stringContaining('winner-selected'),
    );
  });

  it('должен перейти к пулу всех участников если eligible пуст', async () => {
    (prisma.winner.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([pickRow]);

    await useCase.run(giveawayId);

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(winnersService.create).toHaveBeenCalled();
  });

  it('должен исключить уже выигравших из пула (NOT IN в SQL)', async () => {
    (prisma.winner.findMany as jest.Mock).mockResolvedValue([{ userId: 'user-1' }]);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([
      {
        userId: 'user-2',
        twitchUserId: 'tw-2',
        twitchUsername: 'second',
      },
    ]);

    await useCase.run(giveawayId);

    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(winnersService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-2',
        twitchUserId: 'tw-2',
        twitchUsername: 'second',
      }),
    );
  });

  it('должен выбросить BadRequest если нет участников', async () => {
    (prisma.winner.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

    await expect(useCase.run(giveawayId)).rejects.toThrow(BadRequestException);
    expect(winnersService.create).not.toHaveBeenCalled();
  });
});
