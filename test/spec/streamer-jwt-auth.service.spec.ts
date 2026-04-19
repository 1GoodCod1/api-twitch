import { UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { StreamerJwtAuthService } from '../../src/auth/streamer-jwt-auth.service.js';
import { StreamersService } from '../../src/streamers/streamers.service.js';
import { Streamer, StreamerRole } from '@prisma/client';

describe('StreamerJwtAuthService', () => {
  let service: StreamerJwtAuthService;
  let jwtService: JwtService;
  let streamersService: StreamersService;

  const mockStreamer: Streamer = {
    id: 'streamer-1',
    userId: null,
    twitchChannelId: 'twitch-123',
    twitchChannelName: 'Channel',
    twitchUsername: 'channel',
    twitchAvatar: null,
    email: null,
    accessToken: 'access',
    refreshToken: 'refresh',
    tokenExpiresAt: new Date(),
    role: StreamerRole.STREAMER,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    const mockJwt = {
      sign: jest.fn().mockReturnValue('jwt-token-123'),
      decode: jest.fn(),
    };

    const mockStreamers = {
      findById: jest.fn().mockResolvedValue(mockStreamer),
      findByTwitchChannelId: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StreamerJwtAuthService,
        { provide: JwtService, useValue: mockJwt },
        { provide: StreamersService, useValue: mockStreamers },
      ],
    }).compile();

    service = module.get<StreamerJwtAuthService>(StreamerJwtAuthService);
    jwtService = module.get<JwtService>(JwtService);
    streamersService = module.get<StreamersService>(StreamersService);
    jest.clearAllMocks();
    (jwtService.sign as jest.Mock).mockReturnValue('jwt-token-123');
  });

  describe('login', () => {
    it('возвращает access_token и данные стримера', async () => {
      const result = await service.login(mockStreamer);

      expect(result).toEqual({
        access_token: 'jwt-token-123',
        streamer: {
          id: mockStreamer.id,
          twitchChannelId: mockStreamer.twitchChannelId,
          twitchChannelName: mockStreamer.twitchChannelName,
          twitchUsername: mockStreamer.twitchUsername,
          twitchAvatar: mockStreamer.twitchAvatar,
          profileImageUrl: undefined,
          displayName: mockStreamer.twitchChannelName ?? undefined,
          role: 'STREAMER',
        },
      });
      expect(jwtService.sign).toHaveBeenCalledWith(
        expect.objectContaining({
          sub: mockStreamer.id,
          twitchChannelId: mockStreamer.twitchChannelId,
          username: mockStreamer.twitchUsername,
          role: 'STREAMER',
          jti: expect.any(String),
        }),
      );
    });

    it('использует переданный sessionId в jti', async () => {
      await service.login(mockStreamer, 'custom-session-id');

      expect(jwtService.sign).toHaveBeenCalledWith(
        expect.objectContaining({ jti: 'custom-session-id' }),
      );
    });
  });

  describe('validateJwtPayload', () => {
    it('возвращает стримера по sub', async () => {
      const result = await service.validateJwtPayload({ sub: mockStreamer.id });

      expect(result).toEqual(mockStreamer);
      expect(streamersService.findById).toHaveBeenCalledWith(mockStreamer.id);
    });

    it('выбрасывает UnauthorizedException если стример не найден', async () => {
      (streamersService.findById as jest.Mock).mockResolvedValue(null);

      await expect(service.validateJwtPayload({ sub: 'unknown' })).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });
});
