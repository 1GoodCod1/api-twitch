import { UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { AuthService } from '../../src/auth/auth.service';
import { StreamersService } from '../../src/streamers/streamers.service';
import { TwitchService } from '../../src/twitch/twitch.service';
import { Streamer, StreamerRole } from '@prisma/client';

describe('AuthService', () => {
  let service: AuthService;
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
    };

    const mockStreamers = {
      findById: jest.fn().mockResolvedValue(mockStreamer),
      findByTwitchChannelId: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(mockStreamer),
      update: jest.fn().mockResolvedValue(mockStreamer),
    };

    const mockTwitch = {
      getChannelInfo: jest.fn().mockResolvedValue({ id: 'twitch-123', display_name: 'Channel' }),
      getCurrentUser: jest.fn().mockResolvedValue(null),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: JwtService, useValue: mockJwt },
        { provide: ConfigService, useValue: {} },
        { provide: StreamersService, useValue: mockStreamers },
        { provide: TwitchService, useValue: mockTwitch },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    jwtService = module.get<JwtService>(JwtService);
    streamersService = module.get<StreamersService>(StreamersService);
    jest.clearAllMocks();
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
      const result = await service.login(mockStreamer, 'custom-session-id');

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

  describe('getProfileForClient', () => {
    it('возвращает профиль без токенов', async () => {
      const result = await service.getProfileForClient(mockStreamer);

      expect(result).toEqual({
        id: mockStreamer.id,
        twitchChannelId: mockStreamer.twitchChannelId,
        twitchChannelName: mockStreamer.twitchChannelName,
        twitchUsername: mockStreamer.twitchUsername,
        twitchAvatar: mockStreamer.twitchAvatar,
        profileImageUrl: undefined,
        displayName: mockStreamer.twitchChannelName ?? undefined,
        role: 'STREAMER',
      });
    });
  });
});
