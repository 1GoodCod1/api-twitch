import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { SessionGuard } from '../../src/auth/guards/session.guard.js';
import { SessionService } from '../../src/auth/services/session.service.js';
import { STREAMER_SESSION_COOKIE } from '../../src/auth/constants.js';

describe('SessionGuard', () => {
  let guard: SessionGuard;
  let jwtService: JwtService;
  let sessionService: SessionService;

  const createMockContext = (
    overrides: Partial<{
      cookie: string | null;
      userAgent: string;
      xForwardedFor: string;
    }> = {},
  ) => {
    const cookieVal = overrides.cookie === undefined ? 'valid-jwt' : overrides.cookie;
    const req = {
      cookies: cookieVal === null ? {} : { [STREAMER_SESSION_COOKIE]: cookieVal },
      headers: { 'user-agent': overrides.userAgent ?? 'Chrome/120' } as Record<string, string>,
      connection: { remoteAddress: '192.168.1.1' },
      socket: { remoteAddress: '192.168.1.1' },
    };
    if (overrides.xForwardedFor !== undefined) {
      req.headers['x-forwarded-for'] = overrides.xForwardedFor;
    }
    const res = {
      clearCookie: jest.fn(),
    };
    return {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
      }),
    } as unknown as ExecutionContext;
  };

  beforeEach(async () => {
    const mockJwt = {
      verify: jest.fn().mockReturnValue({ sub: 'user-1', jti: 'sess-123' }),
    };

    const mockSession = {
      validateSession: jest.fn().mockResolvedValue({ valid: true }),
      logSuspiciousActivity: jest.fn().mockResolvedValue(undefined),
      terminateSession: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionGuard,
        { provide: JwtService, useValue: mockJwt },
        { provide: SessionService, useValue: mockSession },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue('true') },
        },
      ],
    }).compile();

    guard = module.get<SessionGuard>(SessionGuard);
    jwtService = module.get<JwtService>(JwtService);
    sessionService = module.get<SessionService>(SessionService);
    jest.clearAllMocks();
  });

  it('allows request when cookie and session valid', async () => {
    const ctx = createMockContext();

    const result = await guard.canActivate(ctx);

    expect(result).toBe(true);
    expect(jwtService.verify).toHaveBeenCalledWith('valid-jwt');
    expect(sessionService.validateSession).toHaveBeenCalledWith(
      'sess-123',
      '192.168.1.1',
      'Chrome/120',
    );
  });

  it('throws when no cookie', async () => {
    const ctx = createMockContext({ cookie: null });

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    await expect(guard.canActivate(ctx)).rejects.toThrow('No session token found');
    expect(sessionService.validateSession).not.toHaveBeenCalled();
  });

  it('throws when JWT invalid', async () => {
    (jwtService.verify as jest.Mock).mockImplementation(() => {
      throw new Error('invalid');
    });
    const ctx = createMockContext();

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    await expect(guard.canActivate(ctx)).rejects.toThrow('Invalid session token');
  });

  it('throws when JWT has no jti', async () => {
    (jwtService.verify as jest.Mock).mockReturnValue({ sub: 'user-1' });
    const ctx = createMockContext();

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    await expect(guard.canActivate(ctx)).rejects.toThrow('no session ID');
  });

  it('terminates session and clears cookie when validation fails', async () => {
    (sessionService.validateSession as jest.Mock).mockResolvedValue({
      valid: false,
      reason: 'IP address changed',
      session: { userId: 'user-1', fingerprint: { ip: '1.2.3.4', userAgent: 'Chrome' } },
    });
    const ctx = createMockContext();
    const res = ctx.switchToHttp().getResponse();

    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    await expect(guard.canActivate(ctx)).rejects.toThrow('Session terminated');

    expect(sessionService.logSuspiciousActivity).toHaveBeenCalledWith(
      'user-1',
      'IP address changed',
      expect.any(Object),
    );
    expect(sessionService.terminateSession).toHaveBeenCalledWith('sess-123', 'user-1');
    expect(res.clearCookie).toHaveBeenCalledWith(STREAMER_SESSION_COOKIE, { path: '/' });
  });

  it('uses x-forwarded-for when present', async () => {
    const ctx = createMockContext({ xForwardedFor: '10.0.0.1, 10.0.0.2' });

    await guard.canActivate(ctx);

    expect(sessionService.validateSession).toHaveBeenCalledWith(
      'sess-123',
      '10.0.0.1',
      'Chrome/120',
    );
  });
});
