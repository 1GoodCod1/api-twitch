import { Test, TestingModule } from '@nestjs/testing';
import { ParticipantsService } from '../../src/participants/participants.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { RedisService } from '../../src/redis/redis.service.js';
import { Participant } from '@prisma/client';

describe('ParticipantsService', () => {
  let service: ParticipantsService;
  let prisma: PrismaService;
  let redis: RedisService;

  const mockGiveawayId = 'giveaway-uuid-1';
  const mockUserId = 'user-uuid-1';
  const mockTwitchUserId = 'twitch-123';
  const mockUsername = 'viewer1';

  const mockParticipant: Participant = {
    id: 'participant-uuid-1',
    giveawayId: mockGiveawayId,
    userId: mockUserId,
    twitchUserId: mockTwitchUserId,
    twitchUsername: mockUsername,
    entryMessage: 'привет',
    entryTimestamp: new Date(),
    isEligible: true,
    entryWeight: 1,
    pendingEligibility: false,
    rejectionReason: null,
    createdAt: new Date(),
  };

  beforeEach(async () => {
    const mockPrisma = {
      participant: {
        create: jest.fn().mockResolvedValue(mockParticipant),
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockResolvedValue(mockParticipant),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    const mockRedis = {
      exists: jest.fn().mockResolvedValue(0),
      set: jest.fn().mockResolvedValue(undefined),
      get: jest.fn().mockResolvedValue(null),
      sadd: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(1),
      incr: jest.fn().mockResolvedValue(1),
      getClient: jest.fn().mockReturnValue({
        decr: jest.fn().mockResolvedValue(0),
        keys: jest.fn().mockResolvedValue([]),
        del: jest.fn().mockResolvedValue(0),
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ParticipantsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: RedisService, useValue: mockRedis },
      ],
    }).compile();

    service = module.get<ParticipantsService>(ParticipantsService);
    prisma = module.get<PrismaService>(PrismaService);
    redis = module.get<RedisService>(RedisService);
    jest.clearAllMocks();
  });

  describe('addParticipant', () => {
    it('должен зарегистрировать нового участника и положить в Redis', async () => {
      const result = await service.addParticipant(
        mockGiveawayId,
        mockUserId,
        mockTwitchUserId,
        mockUsername,
        'привет',
        true,
      );

      expect(result).toEqual(mockParticipant);
      expect(prisma.participant.create).toHaveBeenCalledWith({
        data: {
          giveawayId: mockGiveawayId,
          userId: mockUserId,
          twitchUserId: mockTwitchUserId,
          twitchUsername: mockUsername,
          entryMessage: 'привет',
          isEligible: true,
          rejectionReason: undefined,
        },
      });
      expect(redis.set).toHaveBeenCalledWith(
        `participant:${mockGiveawayId}:${mockTwitchUserId}`,
        '1',
        3600,
      );
      expect(redis.sadd).toHaveBeenCalledWith(
        `giveaway:participants:${mockGiveawayId}`,
        mockTwitchUserId,
      );
      expect(redis.incr).toHaveBeenCalledWith(`giveaway:count:eligible:${mockGiveawayId}`);
    });

    it('не должен создавать дубликат, если участник уже есть в Redis', async () => {
      (redis.exists as jest.Mock).mockResolvedValue(1);
      (prisma.participant.findUnique as jest.Mock).mockResolvedValue(mockParticipant);

      const result = await service.addParticipant(
        mockGiveawayId,
        mockUserId,
        mockTwitchUserId,
        mockUsername,
        undefined,
        false,
      );

      expect(result).toEqual(mockParticipant);
      expect(prisma.participant.create).not.toHaveBeenCalled();
    });

    it('должен передавать rejectionReason при isEligible: false', async () => {
      (prisma.participant.create as jest.Mock).mockResolvedValue({
        ...mockParticipant,
        isEligible: false,
        rejectionReason: 'Не подписан',
      });

      await service.addParticipant(
        mockGiveawayId,
        mockUserId,
        mockTwitchUserId,
        mockUsername,
        'msg',
        false,
        'Не подписан',
      );

      expect(prisma.participant.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          isEligible: false,
          rejectionReason: 'Не подписан',
        }),
      });
      expect(redis.incr).not.toHaveBeenCalled();
    });
  });

  describe('hasParticipated', () => {
    it('возвращает true если ключ есть в Redis', async () => {
      (redis.exists as jest.Mock).mockResolvedValue(1);

      const result = await service.hasParticipated(mockGiveawayId, mockTwitchUserId);

      expect(result).toBe(true);
      expect(prisma.participant.findUnique).not.toHaveBeenCalled();
    });

    it('возвращает true если участник найден в БД', async () => {
      (redis.exists as jest.Mock).mockResolvedValue(0);
      (prisma.participant.findUnique as jest.Mock).mockResolvedValue(mockParticipant);

      const result = await service.hasParticipated(mockGiveawayId, mockTwitchUserId);

      expect(result).toBe(true);
      expect(redis.set).toHaveBeenCalledWith(
        `participant:${mockGiveawayId}:${mockTwitchUserId}`,
        '1',
        3600,
      );
    });

    it('возвращает false если участника нет', async () => {
      (redis.exists as jest.Mock).mockResolvedValue(0);
      (prisma.participant.findUnique as jest.Mock).mockResolvedValue(null);

      const result = await service.hasParticipated(mockGiveawayId, mockTwitchUserId);

      expect(result).toBe(false);
    });
  });

  describe('getParticipantCount', () => {
    it('возвращает количество всех участников по умолчанию', async () => {
      (prisma.participant.count as jest.Mock).mockResolvedValue(42);

      const count = await service.getParticipantCount(mockGiveawayId);

      expect(count).toBe(42);
      expect(prisma.participant.count).toHaveBeenCalledWith({
        where: { giveawayId: mockGiveawayId },
      });
    });

    it('фильтрует по eligibleOnly', async () => {
      (prisma.participant.count as jest.Mock).mockResolvedValue(10);

      const count = await service.getParticipantCount(mockGiveawayId, true);

      expect(count).toBe(10);
      expect(prisma.participant.count).toHaveBeenCalledWith({
        where: { giveawayId: mockGiveawayId, isEligible: true },
      });
    });
  });

  describe('getEligibleCountFromRedis', () => {
    it('возвращает число из Redis или 0', async () => {
      (redis.get as jest.Mock).mockResolvedValue('15');
      expect(await service.getEligibleCountFromRedis(mockGiveawayId)).toBe(15);

      (redis.get as jest.Mock).mockResolvedValue(null);
      expect(await service.getEligibleCountFromRedis(mockGiveawayId)).toBe(0);
    });
  });

  describe('clearByGiveawayId', () => {
    it('удаляет участников в БД и ключи в Redis', async () => {
      const redisClient = redis.getClient();
      (redisClient.keys as jest.Mock).mockResolvedValue([
        `participant:${mockGiveawayId}:user1`,
        `participant:${mockGiveawayId}:user2`,
      ]);
      (prisma.participant.deleteMany as jest.Mock).mockResolvedValue({ count: 2 });

      const deleted = await service.clearByGiveawayId(mockGiveawayId);

      expect(deleted).toBe(2);
      expect(prisma.participant.deleteMany).toHaveBeenCalledWith({
        where: { giveawayId: mockGiveawayId },
      });
      expect(redisClient.del).toHaveBeenCalled();
      expect(redisClient.del).toHaveBeenCalledWith(`giveaway:participants:${mockGiveawayId}`);
      expect(redisClient.del).toHaveBeenCalledWith(`giveaway:count:eligible:${mockGiveawayId}`);
    });
  });
});
