import { Test, TestingModule } from '@nestjs/testing';
import { AuthService } from '../../src/auth/auth.service.js';
import { TwitchStreamerAuthService } from '../../src/auth/twitch-streamer-auth.service.js';
import { StreamerJwtAuthService } from '../../src/auth/streamer-jwt-auth.service.js';
import { StreamerProfileAuthService } from '../../src/auth/streamer-profile-auth.service.js';
import { Streamer, StreamerRole } from '@prisma/client';
import { FULL_ASSISTANT_PERMISSIONS } from '../../src/auth/types/streamer-access-jwt.types.js';

describe('AuthService (facade)', () => {
  let service: AuthService;
  let twitchStreamerAuth: jest.Mocked<Pick<TwitchStreamerAuthService, 'validateTwitchStreamer'>>;
  let streamerJwt: jest.Mocked<
    Pick<StreamerJwtAuthService, 'login' | 'validateJwtPayload' | 'decodeSessionClaims'>
  >;
  let streamerProfile: jest.Mocked<
    Pick<
      StreamerProfileAuthService,
      'getProfileForClient' | 'decryptAccessToken' | 'decryptRefreshToken'
    >
  >;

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
    twitchStreamerAuth = { validateTwitchStreamer: jest.fn() };
    streamerJwt = {
      login: jest.fn(),
      validateJwtPayload: jest.fn(),
      decodeSessionClaims: jest.fn(),
    };
    streamerProfile = {
      getProfileForClient: jest.fn(),
      decryptAccessToken: jest.fn(),
      decryptRefreshToken: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: TwitchStreamerAuthService, useValue: twitchStreamerAuth },
        { provide: StreamerJwtAuthService, useValue: streamerJwt },
        { provide: StreamerProfileAuthService, useValue: streamerProfile },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    jest.clearAllMocks();
  });

  it('login делегирует в StreamerJwtAuthService', async () => {
    streamerJwt.login.mockReturnValue({
      access_token: 'jwt-token-123',
      refresh_token: 'rt-token-123',
      jti: 'session-uuid',
      streamer: {
        id: mockStreamer.id,
        twitchChannelId: mockStreamer.twitchChannelId,
        twitchChannelName: mockStreamer.twitchChannelName,
        twitchUsername: mockStreamer.twitchUsername,
        twitchAvatar: mockStreamer.twitchAvatar,
        profileImageUrl: undefined,
        displayName: mockStreamer.twitchChannelName ?? undefined,
        role: StreamerRole.STREAMER,
        accessRole: 'OWNER',
        actor: null,
        permissions: { ...FULL_ASSISTANT_PERMISSIONS },
      },
    });

    const result = service.login(mockStreamer);

    expect(streamerJwt.login).toHaveBeenCalledWith(mockStreamer, undefined);
    expect(result.access_token).toBe('jwt-token-123');
  });

  it('validateJwtPayload делегирует в StreamerJwtAuthService', async () => {
    streamerJwt.validateJwtPayload.mockResolvedValue(mockStreamer);
    const result = await service.validateJwtPayload({ sub: mockStreamer.id });
    expect(streamerJwt.validateJwtPayload).toHaveBeenCalledWith({ sub: mockStreamer.id });
    expect(result).toEqual(mockStreamer);
  });

  it('getProfileForClient делегирует в StreamerProfileAuthService', async () => {
    const profile = {
      id: mockStreamer.id,
      twitchChannelId: mockStreamer.twitchChannelId,
      twitchChannelName: mockStreamer.twitchChannelName,
      twitchUsername: mockStreamer.twitchUsername,
      twitchAvatar: mockStreamer.twitchAvatar,
      profileImageUrl: undefined,
      displayName: mockStreamer.twitchChannelName ?? undefined,
      role: 'STREAMER',
      accessRole: 'OWNER' as const,
      actor: null,
      permissions: { ...FULL_ASSISTANT_PERMISSIONS },
      workspaces: [],
    };
    streamerProfile.getProfileForClient.mockResolvedValue(profile);

    const result = await service.getProfileForClient(mockStreamer);

    expect(streamerProfile.getProfileForClient).toHaveBeenCalledWith(mockStreamer);
    expect(result).toEqual(profile);
  });
});
