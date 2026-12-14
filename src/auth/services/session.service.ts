import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../../redis/redis.service.js';
import { SessionValidationService, SecurityLevel } from './session-validation.service.js';
import { parseRefreshTokenExpiry } from '../constants.js';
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
  private readonly DEFAULT_SECURITY_LEVEL = SecurityLevel.RELAXED;

  constructor(
    private redisService: RedisService,
    private validationService: SessionValidationService,
    configService: ConfigService,
  ) {
    this.sessionTtlSec = parseRefreshTokenExpiry(configService.get<string>('RT_EXPIRES_IN'));
  }

  /**
   * Creates fingerprint hash from IP, User-Agent and optional deviceId
   */
  createFingerprint(ip: string, userAgent: string, deviceId?: string): string {
    const data = `${ip}:${userAgent}:${deviceId || 'unknown'}`;
    return createHash('sha256').update(data).digest('hex');
  }

  /**
   * Saves session with fingerprint to Redis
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

    // Save session
    await this.redisService.set(
      `${this.SESSION_PREFIX}${sessionId}`,
      JSON.stringify(sessionData),
      this.sessionTtlSec,
    );

    // Add sessionId to user's sessions set
    await this.redisService.sadd(`${this.USER_SESSIONS_PREFIX}${userId}`, sessionId);
    await this.redisService.expire(`${this.USER_SESSIONS_PREFIX}${userId}`, this.sessionTtlSec);
  }

  /**
   * Validates session by fingerprint with flexible IP validation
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

    let sessionData: string | null;
    try {
      sessionData = await this.redisService.get(sessionKey);
    } catch (error) {
      this.logger.error(
        `Failed to retrieve session ${sessionId} from Redis`,
        error instanceof Error ? error.message : String(error),
      );
      return { valid: false, reason: 'Session retrieval failed' };
    }

    if (!sessionData) {
      return { valid: false, reason: 'Session not found' };
    }

    let session: ActiveSession;
    try {
      session = JSON.parse(sessionData);
    } catch (error) {
      this.logger.error(
        `Failed to parse session data for ${sessionId}`,
        error instanceof Error ? error.message : String(error),
      );
      return { valid: false, reason: 'Invalid session data' };
    }

    const { fingerprint } = session;
    const level = securityLevel || this.DEFAULT_SECURITY_LEVEL;

    // Use flexible validation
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

    // Log IP change but do NOT update stored fingerprint
    // (prevents stolen cookies from working across subnets)
    if (fingerprint.ip !== currentIp) {
      this.logger.log(
        `IP changed within acceptable risk for user ${session.userId}. ` +
          `${fingerprint.ip} → ${currentIp}. Fingerprint NOT updated.`,
      );
    }

    // Update lastUsedAt
    fingerprint.lastUsedAt = new Date().toISOString();
    try {
      await this.redisService.set(sessionKey, JSON.stringify(session), this.sessionTtlSec);
    } catch (error) {
      this.logger.error(
        `Failed to update session ${sessionId}`,
        error instanceof Error ? error.message : String(error),
      );
      // Don't fail validation due to update error - session is still valid
    }

    return { valid: true, session, riskScore: validation.riskScore };
  }

  /**
   * Gets all active sessions for a user
   */
  async getUserSessions(userId: string): Promise<ActiveSession[]> {
    try {
      const sessionIds = await this.redisService.smembers(`${this.USER_SESSIONS_PREFIX}${userId}`);
      if (!sessionIds || sessionIds.length === 0) {
        return [];
      }

      const sessions: ActiveSession[] = [];
      for (const sessionId of sessionIds) {
        try {
          const sessionData = await this.redisService.get(`${this.SESSION_PREFIX}${sessionId}`);
          if (sessionData) {
            const session = JSON.parse(sessionData);
            sessions.push({ ...session, sessionId });
          }
        } catch (error) {
          this.logger.warn(
            `Failed to parse session ${sessionId} for user ${userId}`,
            error instanceof Error ? error.message : String(error),
          );
          // Skip invalid sessions
        }
      }

      return sessions;
    } catch (error) {
      this.logger.error(
        `Failed to retrieve user sessions for ${userId}`,
        error instanceof Error ? error.message : String(error),
      );
      return [];
    }
  }

  /**
   * Terminates a specific session
   */
  /**
   * Жива ли сессия токена (ключ есть в Redis). Сессия заводится при входе и обновлении токена
   * и удаляется при выходе/ротации — после этого токен доступа сразу перестаёт работать.
   */
  async isActive(sessionId: string): Promise<boolean> {
    return (await this.redisService.exists(`${this.SESSION_PREFIX}${sessionId}`)) === 1;
  }

  async terminateSession(sessionId: string, userId: string): Promise<void> {
    try {
      await Promise.all([
        this.redisService.del(`${this.SESSION_PREFIX}${sessionId}`),
        this.redisService.srem(`${this.USER_SESSIONS_PREFIX}${userId}`, sessionId),
      ]);
      this.logger.log(`Session ${sessionId} terminated for user ${userId}`);
    } catch (error) {
      this.logger.error(
        `Failed to terminate session ${sessionId}`,
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
  }

  /**
   * Terminates ALL user sessions (optionally except current)
   */
  async terminateAllUserSessions(userId: string, exceptSessionId?: string): Promise<number> {
    try {
      const sessionIds = await this.redisService.smembers(`${this.USER_SESSIONS_PREFIX}${userId}`);
      if (!sessionIds || sessionIds.length === 0) {
        return 0;
      }

      // Убираем из списка пользователя только завершённые сеансы: текущий (exceptSessionId)
      // должен остаться в учёте, иначе следующее «завершить все» его не найдёт
      const userSetKey = `${this.USER_SESSIONS_PREFIX}${userId}`;
      const toTerminate = sessionIds.filter((sessionId) => sessionId !== exceptSessionId);
      await Promise.all(
        toTerminate.map(async (sessionId) => {
          await this.redisService.del(`${this.SESSION_PREFIX}${sessionId}`);
          await this.redisService.srem(userSetKey, sessionId);
        }),
      );
      const terminatedCount = toTerminate.length;

      this.logger.warn(`All sessions terminated for user ${userId}. Count: ${terminatedCount}`);
      return terminatedCount;
    } catch (error) {
      this.logger.error(
        `Failed to terminate all sessions for user ${userId}`,
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
  }

  /**
   * Extracts sessionId from JWT payload
   */
  extractSessionId(jwtPayload: Record<string, unknown>): string | null {
    const jti = jwtPayload.jti;
    return typeof jti === 'string' ? jti : null;
  }

  /**
   * Logs suspicious activity
   */
  async logSuspiciousActivity(
    userId: string,
    reason: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    const logKey = `suspicious-activity:${userId}:${Date.now()}`;

    try {
      await this.redisService.set(
        logKey,
        JSON.stringify({ reason, details, timestamp: new Date().toISOString() }),
        86400, // 24 hours
      );
    } catch (error) {
      // Log to stderr as fallback if Redis fails
      this.logger.error(
        `Failed to log suspicious activity to Redis for user ${userId}: ${reason}`,
        error instanceof Error ? error.message : String(error),
      );
    }

    this.logger.error(
      `Suspicious activity detected for user ${userId}: ${reason}`,
      JSON.stringify(details),
    );
  }
}
