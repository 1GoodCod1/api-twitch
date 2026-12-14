import { Test, TestingModule } from '@nestjs/testing';
import { StreamerProfileAuthService } from '../../src/auth/streamer-profile-auth.service.js';
import { StreamerAssistantService } from '../../src/auth/streamer-assistant.service.js';
import { FULL_ASSISTANT_PERMISSIONS } from '../../src/auth/types/streamer-access-jwt.types.js';
import { StreamersService } from '../../src/streamers/streamers.service.js';
import { TwitchService } from '../../src/twitch/twitch.service.js';
import { CryptoService } from '../../src/common/crypto/crypto.service.js';
import { Streamer, StreamerRole } from '@prisma/client';

describe('StreamerProfileAuthService', () => {
  let service: StreamerProfileAuthService;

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
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StreamerProfileAuthService,
        {
          provide: CryptoService,
          useValue: { decrypt: jest.fn(), encrypt: jest.fn() },
        },
        { provide: TwitchService, useValue: { getCurrentUser: jest.fn().mockResolvedValue(null) } },
        { provide: StreamersService, useValue: { update: jest.fn() } },
        {
          provide: StreamerAssistantService,
          useValue: { listWorkspacesForTwitchId: jest.fn().mockResolvedValue([]) },
        },
      ],
    }).compile();

    service = module.get<StreamerProfileAuthService>(StreamerProfileAuthService);
  });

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
      accessRole: 'OWNER',
      actor: null,
      permissions: { ...FULL_ASSISTANT_PERMISSIONS },
      workspaces: [],
    });
  });
});
