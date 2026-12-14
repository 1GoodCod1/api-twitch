import { Test, TestingModule } from '@nestjs/testing';
import {
  SessionValidationService,
  SecurityLevel,
} from '../../src/auth/services/session-validation.service.js';
import type { SessionFingerprint } from '../../src/auth/services/session.service.js';

describe('SessionValidationService', () => {
  let service: SessionValidationService;

  const baseFingerprint: SessionFingerprint = {
    ip: '192.168.1.100',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [SessionValidationService],
    }).compile();

    service = module.get<SessionValidationService>(SessionValidationService);
  });

  describe('validateFingerprint', () => {
    describe('STRICT level', () => {
      it('valid when IP and User-Agent match exactly', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.100',
          'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
          SecurityLevel.STRICT,
        );
        expect(result.valid).toBe(true);
        expect(result.riskScore).toBe(0);
      });

      it('invalid when IP differs (strict)', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.101',
          'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
          SecurityLevel.STRICT,
        );
        expect(result.valid).toBe(false);
        expect(result.riskScore).toBe(50);
        expect(result.reason).toContain('IP');
      });

      it('invalid when User-Agent differs', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.100',
          'Mozilla/5.0 (Linux) Firefox/115.0',
          SecurityLevel.STRICT,
        );
        expect(result.valid).toBe(false);
        expect(result.riskScore).toBe(50);
        expect(result.reason).toContain('Browser');
      });

      it('invalid when both IP and UA differ', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '10.0.0.1',
          'Mozilla/5.0 (Linux) Firefox/115.0',
          SecurityLevel.STRICT,
        );
        expect(result.valid).toBe(false);
        expect(result.riskScore).toBe(100);
      });
    });

    describe('MODERATE level (default)', () => {
      it('valid when IP and UA match', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.100',
          'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
          SecurityLevel.MODERATE,
        );
        expect(result.valid).toBe(true);
        expect(result.riskScore).toBe(0);
      });

      it('valid when IP in same subnet /24, same UA', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.200',
          'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
          SecurityLevel.MODERATE,
        );
        expect(result.valid).toBe(true);
        expect(result.riskScore).toBe(10);
      });

      it('valid when IP in different subnet but riskScore < 60', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.2.100',
          'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
          SecurityLevel.MODERATE,
        );
        expect(result.valid).toBe(true);
        expect(result.riskScore).toBe(40);
      });

      it('invalid when different subnet AND different UA', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.2.100',
          'Mozilla/5.0 (Linux) Firefox/115.0',
          SecurityLevel.MODERATE,
        );
        expect(result.valid).toBe(false);
        expect(result.riskScore).toBe(90);
        expect(result.reason).toBeDefined();
      });
    });

    describe('RELAXED level', () => {
      it('valid when only IP changed, same UA', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '100.200.50.99',
          'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
          SecurityLevel.RELAXED,
        );
        expect(result.valid).toBe(true);
        expect(result.riskScore).toBe(5);
      });

      it('still valid when UA changed within relaxed risk budget', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.100',
          'Mozilla/5.0 (Linux) Firefox/115.0',
          SecurityLevel.RELAXED,
        );
        expect(result.valid).toBe(true);
        expect(result.riskScore).toBe(50);
      });
    });

    describe('User-Agent minor version tolerance', () => {
      it('allows minor Chrome version difference', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.100',
          'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0.6099.234',
          SecurityLevel.STRICT,
        );
        expect(result.valid).toBe(true);
      });

      it('rejects different browser (Chrome vs Firefox)', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.100',
          'Mozilla/5.0 (Windows NT 10.0) Firefox/120.0',
          SecurityLevel.STRICT,
        );
        expect(result.valid).toBe(false);
      });

      it('rejects different OS (Windows vs Linux)', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.100',
          'Mozilla/5.0 (Linux) Chrome/120.0',
          SecurityLevel.STRICT,
        );
        expect(result.valid).toBe(false);
      });
    });

    describe('default level (MODERATE)', () => {
      it('uses MODERATE when level not passed', () => {
        const result = service.validateFingerprint(
          baseFingerprint,
          '192.168.1.150',
          baseFingerprint.userAgent,
        );
        expect(result.valid).toBe(true);
        expect(result.riskScore).toBe(10);
      });
    });
  });
});
