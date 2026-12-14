import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { SessionService } from '../../src/auth/services/session.service.js';
import { RedisService } from '../../src/redis/redis.service.js';
import {
  SessionValidationService,
  SecurityLevel,
} from '../../src/auth/services/session-validation.service.js';
import type { SessionFingerprint, ActiveSession } from '../../src/auth/services/session.service.js';

describe('SessionService', () => {
  let service: SessionService;
  let redisService: RedisService;
  let validationService: SessionValidationService;

  const mockFingerprint: SessionFingerprint = {
    ip: '192.168.1.100',
    userAgent: 'Chrome/120',
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  };

  const mockSession: ActiveSession = {
    sessionId: 'sess-123',
    userId: 'user-1',
    fingerprint: { ...mockFingerprint },
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86400 * 1000).toISOString(),
  };

  beforeEach(async () => {
    const mockRedis = {
      set: jest.fn().mockResolvedValue(undefined),
      get: jest.fn(),
      del: jest.fn().mockResolvedValue(1),
      sadd: jest.fn().mockResolvedValue(1),
      smembers: jest.fn().mockResolvedValue([]),
      srem: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(1),
    };

    const mockValidation = {
      validateFingerprint: jest.fn().mockReturnValue({
        valid: true,
        riskScore: 0,
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionService,
        { provide: RedisService, useValue: mockRedis },
        { provide: SessionValidationService, useValue: mockValidation },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue('7d') } },
      ],
    }).compile();

    service = module.get<SessionService>(SessionService);
    redisService = module.get<RedisService>(RedisService);
    validationService = module.get<SessionValidationService>(SessionValidationService);
    jest.clearAllMocks();
  });

  describe('createFingerprint', () => {
    it('returns deterministic hash for same input', () => {
      const hash1 = service.createFingerprint('1.2.3.4', 'Chrome');
      const hash2 = service.createFingerprint('1.2.3.4', 'Chrome');
      expect(hash1).toBe(hash2);
      expect(hash1).toMatch(/^[a-f0-9]{64}$/);
    });

    it('returns different hash for different input', () => {
      const hash1 = service.createFingerprint('1.2.3.4', 'Chrome');
      const hash2 = service.createFingerprint('1.2.3.5', 'Chrome');
      expect(hash1).not.toBe(hash2);
    });
  });

  describe('createSession', () => {
    it('saves session and adds to user sessions set', async () => {
      await service.createSession('sess-1', 'user-1', '1.2.3.4', 'Chrome/120');

      expect(redisService.set).toHaveBeenCalledWith(
        'session:sess-1',
        expect.stringContaining('"userId":"user-1"'),
        7 * 24 * 60 * 60,
      );
      expect(redisService.sadd).toHaveBeenCalledWith('user-sessions:user-1', 'sess-1');
      expect(redisService.expire).toHaveBeenCalledWith('user-sessions:user-1', 7 * 24 * 60 * 60);
    });
  });

  describe('validateSession', () => {
    it('returns valid: false when session not in Redis', async () => {
      (redisService.get as jest.Mock).mockResolvedValue(null);

      const result = await service.validateSession('sess-1', '1.2.3.4', 'Chrome');

      expect(result.valid).toBe(false);
      expect(result.reason).toBe('Session not found');
      expect(validationService.validateFingerprint).not.toHaveBeenCalled();
    });

    it('returns valid: false when session data is invalid JSON', async () => {
      (redisService.get as jest.Mock).mockResolvedValue('not-json');

      const result = await service.validateSession('sess-1', '1.2.3.4', 'Chrome');

      expect(result.valid).toBe(false);
      expect(result.reason).toBe('Invalid session data');
    });

    it('returns valid: true and updates lastUsedAt when validation passes', async () => {
      (redisService.get as jest.Mock)
        .mockResolvedValueOnce(JSON.stringify(mockSession))
        .mockResolvedValue(JSON.stringify(mockSession));
      (validationService.validateFingerprint as jest.Mock).mockReturnValue({
        valid: true,
        riskScore: 0,
      });

      const result = await service.validateSession('sess-123', '192.168.1.100', 'Chrome/120');

      expect(result.valid).toBe(true);
      expect(validationService.validateFingerprint).toHaveBeenCalledWith(
        expect.objectContaining({
          ip: mockSession.fingerprint.ip,
          userAgent: mockSession.fingerprint.userAgent,
          createdAt: mockSession.fingerprint.createdAt,
        }),
        '192.168.1.100',
        'Chrome/120',
        SecurityLevel.RELAXED,
      );
      expect(redisService.set).toHaveBeenCalled();
    });

    it('returns valid: false when validation fails', async () => {
      (redisService.get as jest.Mock).mockResolvedValue(JSON.stringify(mockSession));
      (validationService.validateFingerprint as jest.Mock).mockReturnValue({
        valid: false,
        reason: 'IP address changed',
        riskScore: 50,
      });

      const result = await service.validateSession('sess-123', '5.6.7.8', 'Chrome/120');

      expect(result.valid).toBe(false);
      expect(result.reason).toBe('IP address changed');
      expect(result.riskScore).toBe(50);
      expect(redisService.set).not.toHaveBeenCalled();
    });

    it('keeps the stored fingerprint IP when the IP changes within the subnet', async () => {
      const sessionWithFingerprint = {
        ...mockSession,
        fingerprint: { ...mockSession.fingerprint },
      };
      (redisService.get as jest.Mock)
        .mockResolvedValueOnce(JSON.stringify(sessionWithFingerprint))
        .mockResolvedValue(JSON.stringify(sessionWithFingerprint));
      (validationService.validateFingerprint as jest.Mock).mockReturnValue({
        valid: true,
        riskScore: 10,
      });

      const result = await service.validateSession('sess-123', '192.168.1.150', 'Chrome/120');

      expect(result.valid).toBe(true);
      // IP в отпечатке не перезаписываем: украденная cookie не должна «переезжать» на новый адрес
      const saved = JSON.parse((redisService.set as jest.Mock).mock.calls[0][1] as string);
      expect(saved.fingerprint.ip).toBe('192.168.1.100');
      expect(saved.fingerprint.lastUsedAt).toBeDefined();
    });
  });

  describe('getUserSessions', () => {
    it('returns empty array when no sessions', async () => {
      (redisService.smembers as jest.Mock).mockResolvedValue([]);

      const result = await service.getUserSessions('user-1');

      expect(result).toEqual([]);
    });

    it('returns list of active sessions', async () => {
      (redisService.smembers as jest.Mock).mockResolvedValue(['sess-1', 'sess-2']);
      (redisService.get as jest.Mock)
        .mockResolvedValueOnce(JSON.stringify({ ...mockSession, sessionId: undefined }))
        .mockResolvedValueOnce(JSON.stringify({ ...mockSession, sessionId: undefined }));

      const result = await service.getUserSessions('user-1');

      expect(result).toHaveLength(2);
      expect(result[0].sessionId).toBe('sess-1');
      expect(result[1].sessionId).toBe('sess-2');
    });
  });

  describe('terminateSession', () => {
    it('deletes session key and removes from user set', async () => {
      await service.terminateSession('sess-1', 'user-1');

      expect(redisService.del).toHaveBeenCalledWith('session:sess-1');
      expect(redisService.srem).toHaveBeenCalledWith('user-sessions:user-1', 'sess-1');
    });
  });

  describe('terminateAllUserSessions', () => {
    it('returns 0 when no sessions', async () => {
      (redisService.smembers as jest.Mock).mockResolvedValue([]);

      const count = await service.terminateAllUserSessions('user-1');

      expect(count).toBe(0);
      expect(redisService.del).not.toHaveBeenCalled();
    });

    it('terminates all sessions except current', async () => {
      (redisService.smembers as jest.Mock).mockResolvedValue(['sess-1', 'sess-2', 'sess-3']);

      const count = await service.terminateAllUserSessions('user-1', 'sess-2');

      expect(count).toBe(2);
      expect(redisService.del).toHaveBeenCalledTimes(2);
      expect(redisService.srem).toHaveBeenCalledTimes(2);
    });
  });

  describe('extractSessionId', () => {
    it('returns jti from payload', () => {
      expect(service.extractSessionId({ jti: 'sess-abc' })).toBe('sess-abc');
    });

    it('returns null when no jti', () => {
      expect(service.extractSessionId({ sub: 'user-1' })).toBeNull();
    });
  });

  describe('logSuspiciousActivity', () => {
    it('calls Redis set with log key', async () => {
      await service.logSuspiciousActivity('user-1', 'IP changed', { ip: '1.2.3.4' });

      expect(redisService.set).toHaveBeenCalledWith(
        expect.stringMatching(/^suspicious-activity:user-1:\d+$/),
        expect.stringContaining('IP changed'),
        86400,
      );
    });
  });
});
