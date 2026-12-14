import { UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { StreamerJwtAuthService } from '../../src/auth/streamer-jwt-auth.service.js';
import { StreamersService } from '../../src/streamers/streamers.service.js';
import { ConfigService } from '@nestjs/config';
import { TwitchService } from '../../src/twitch/twitch.service.js';
import { StreamerAssistantService } from '../../src/auth/streamer-assistant.service.js';
import { FULL_ASSISTANT_PERMISSIONS } from '../../src/auth/types/streamer-access-jwt.types.js';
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
    botEnabled: false,
    botWatchtime: true,
    botStreak: true,
    botCommands: true,
    blocklistShare: false,
    networkBlockMin: 0,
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
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
        {
          provide: TwitchService,
          useValue: {
            getBroadcasterTypeByHelixUserId: jest.fn().mockResolvedValue('affiliate'),
            isNonAffiliateAllowedByBroadcastActivity: jest.fn().mockResolvedValue(true),
          },
        },
        {
          provide: StreamerAssistantService,
          useValue: { getRawForStreamer: jest.fn(), toSessionActor: jest.fn() },
        },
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
      const result = service.login(mockStreamer);

      expect(result).toEqual({
        access_token: 'jwt-token-123',
        refresh_token: 'jwt-token-123',
        jti: expect.any(String),
        streamer: {
          id: mockStreamer.id,
          twitchChannelId: mockStreamer.twitchChannelId,
          twitchChannelName: mockStreamer.twitchChannelName,
          twitchUsername: mockStreamer.twitchUsername,
          twitchAvatar: mockStreamer.twitchAvatar,
          profileImageUrl: undefined,
          displayName: mockStreamer.twitchChannelName ?? undefined,
          role: 'STREAMER',
          accessRole: 'OWNER',
          actor: null,
          permissions: { ...FULL_ASSISTANT_PERMISSIONS },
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
        expect.anything(),
      );
    });

    it('использует переданный sessionId в jti', async () => {
      service.login(mockStreamer, 'custom-session-id');

      expect(jwtService.sign).toHaveBeenCalledWith(
        expect.objectContaining({ jti: 'custom-session-id' }),
        expect.anything(),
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
