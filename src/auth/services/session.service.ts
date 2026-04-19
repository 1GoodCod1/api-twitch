import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../../redis/redis.service.js';
import { SessionValidationService, SecurityLevel } from './session-validation.service.js';
import { parseJwtExpiresToSeconds } from '../constants.js';
import { createHash } from 'crypto';

export interface SessionFingerprint {
  ip: string;
  userAgent: string;
  deviceId?: string;
  createdAt: string;
  lastUsedAt: string;
}

export interface ActiveSession {
  sessionId: string;
  userId: string;
  fingerprint: SessionFingerprint;
  issuedAt: string;
  expiresAt: string;
}

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);
  private readonly SESSION_PREFIX = 'session:';
  private readonly USER_SESSIONS_PREFIX = 'user-sessions:';
  private readonly sessionTtlSec: number;
  private readonly DEFAULT_SECURITY_LEVEL = SecurityLevel.MODERATE;

  constructor(
    private redisService: RedisService,
    private validationService: SessionValidationService,
    configService: ConfigService,
  ) {
    this.sessionTtlSec = parseJwtExpiresToSeconds(configService.get<string>('JWT_EXPIRES_IN'));
  }

  /**
   * Создаёт fingerprint из IP, User-Agent и опционального deviceId
   */
  createFingerprint(ip: string, userAgent: string, deviceId?: string): string {
    const data = `${ip}:${userAgent}:${deviceId || 'unknown'}`;
    return createHash('sha256').update(data).digest('hex');
  }

  /**
   * Сохраняет сессию с fingerprint в Redis
   */
  async createSession(
    sessionId: string,
    userId: string,
    ip: string,
    userAgent: string,
    deviceId?: string,
  ): Promise<void> {
    const fingerprint: SessionFingerprint = {
      ip,
      userAgent,
      deviceId,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    const sessionData = {
      userId,
      fingerprint,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + this.sessionTtlSec * 1000).toISOString(),
    };

    // Сохраняем сессию
    await this.redisService.set(
      `${this.SESSION_PREFIX}${sessionId}`,
      JSON.stringify(sessionData),
      this.sessionTtlSec,
    );

    // Добавляем sessionId в список сессий пользователя
    await this.redisService.sadd(`${this.USER_SESSIONS_PREFIX}${userId}`, sessionId);
    await this.redisService.expire(`${this.USER_SESSIONS_PREFIX}${userId}`, this.sessionTtlSec);
  }

  /**
   * Проверяет валидность сессии по fingerprint
   * Использует гибкую проверку с учётом динамического IP
   */
  async validateSession(
    sessionId: string,
    currentIp: string,
    currentUserAgent: string,
    securityLevel?: SecurityLevel,
  ): Promise<{ 
    valid: boolean; 
    reason?: string; 
    session?: ActiveSession; 
    riskScore?: number;
  }> {
    const sessionKey = `${this.SESSION_PREFIX}${sessionId}`;
    const sessionData = await this.redisService.get(sessionKey);

    if (!sessionData) {
      return { valid: false, reason: 'Session not found' };
    }

    let session: ActiveSession;
    try {
      session = JSON.parse(sessionData);
    } catch {
      return { valid: false, reason: 'Invalid session data' };
    }

    const { fingerprint } = session;
    const level = securityLevel || this.DEFAULT_SECURITY_LEVEL;

    // Используем гибкую валидацию
    const validation = this.validationService.validateFingerprint(
      fingerprint,
      currentIp,
      currentUserAgent,
      level,
    );

    if (!validation.valid) {
      this.logger.warn(
        `Session validation failed for user ${session.userId}. ` +
        `Risk score: ${validation.riskScore}, Reason: ${validation.reason}`,
      );
      return {
        valid: false,
        reason: validation.reason,
        session,
        riskScore: validation.riskScore,
      };
    }

    // Фиксируем несовпадение IP в логах, но НЕ обновляем сохранённый fingerprint:
    // это устраняло бы защиту от украденного cookie в пределах подсети.
    if (fingerprint.ip !== currentIp) {
      this.logger.log(
        `IP changed within acceptable risk for user ${session.userId}. ` +
        `${fingerprint.ip} → ${currentIp}. Fingerprint NOT updated.`,
      );
    }

    // Обновляем lastUsedAt
    fingerprint.lastUsedAt = new Date().toISOString();
    await this.redisService.set(sessionKey, JSON.stringify(session), this.sessionTtlSec);

    return { valid: true, session, riskScore: validation.riskScore };
  }

  /**
   * Получает все активные сессии пользователя
   */
  async getUserSessions(userId: string): Promise<ActiveSession[]> {
    const sessionIds = await this.redisService.smembers(`${this.USER_SESSIONS_PREFIX}${userId}`);
    if (!sessionIds || sessionIds.length === 0) {
      return [];
    }

    const sessions: ActiveSession[] = [];
    for (const sessionId of sessionIds) {
      const sessionData = await this.redisService.get(`${this.SESSION_PREFIX}${sessionId}`);
      if (sessionData) {
        try {
          const session = JSON.parse(sessionData);
          sessions.push({ ...session, sessionId });
        } catch {
          // Пропускаем невалидные сессии
        }
      }
    }

    return sessions;
  }

  /**
   * Завершает конкретную сессию
   */
  async terminateSession(sessionId: string, userId: string): Promise<void> {
    await this.redisService.del(`${this.SESSION_PREFIX}${sessionId}`);
    await this.redisService.srem(`${this.USER_SESSIONS_PREFIX}${userId}`, sessionId);
    this.logger.log(`Session ${sessionId} terminated for user ${userId}`);
  }

  /**
   * Завершает ВСЕ сессии пользователя (кроме текущей, если указана)
   */
  async terminateAllUserSessions(userId: string, exceptSessionId?: string): Promise<number> {
    const sessionIds = await this.redisService.smembers(`${this.USER_SESSIONS_PREFIX}${userId}`);
    if (!sessionIds || sessionIds.length === 0) {
      return 0;
    }

    let terminatedCount = 0;
    for (const sessionId of sessionIds) {
      if (sessionId !== exceptSessionId) {
        await this.terminateSession(sessionId, userId);
        terminatedCount++;
      }
    }

    this.logger.warn(`All sessions terminated for user ${userId}. Count: ${terminatedCount}`);
    return terminatedCount;
  }

  /**
   * Извлекает sessionId из JWT
   */
  extractSessionId(jwtPayload: Record<string, unknown>): string | null {
    const jti = jwtPayload.jti;
    return typeof jti === 'string' ? jti : null;
  }

  /**
   * Логирует подозрительную активность
   */
  async logSuspiciousActivity(
    userId: string,
    reason: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    const logKey = `suspicious-activity:${userId}:${Date.now()}`;
    await this.redisService.set(
      logKey,
      JSON.stringify({ reason, details, timestamp: new Date().toISOString() }),
      86400, // 24 часа
    );
    
    this.logger.error(
      `Suspicious activity detected for user ${userId}: ${reason}`,
      JSON.stringify(details),
    );
  }
}
