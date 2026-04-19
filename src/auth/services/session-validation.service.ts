import { Injectable, Logger } from '@nestjs/common';
import { SessionFingerprint } from './session.service';

export enum SecurityLevel {
  STRICT = 'strict',       // Точное совпадение IP + UA
  MODERATE = 'moderate',   // Подсеть /24 + UA
  RELAXED = 'relaxed',     // Только User-Agent
}

export interface IpValidationDetails {
  expected?: string;
  current?: string;
  reason?: string;
  subnet?: boolean;
}

export interface SessionValidationDetails {
  userAgentMismatch?: { expected: string; current: string };
  ipValidation?: IpValidationDetails;
}

export interface ValidationResult {
  valid: boolean;
  reason?: string;
  riskScore: number; // 0-100, где 0 = безопасно, 100 = критично
  details?: SessionValidationDetails;
}

@Injectable()
export class SessionValidationService {
  private readonly logger = new Logger(SessionValidationService.name);

  /**
   * Валидирует сессию с учётом уровня безопасности
   */
  validateFingerprint(
    stored: SessionFingerprint,
    currentIp: string,
    currentUserAgent: string,
    securityLevel: SecurityLevel = SecurityLevel.MODERATE,
  ): ValidationResult {
    let riskScore = 0;
    const details: SessionValidationDetails = {};

    // Проверка User-Agent (обязательная для всех уровней)
    const uaMatch = this.validateUserAgent(stored.userAgent, currentUserAgent);
    if (!uaMatch.match) {
      riskScore += 50;
      details.userAgentMismatch = {
        expected: stored.userAgent,
        current: currentUserAgent,
      };
    }

    // Проверка IP в зависимости от уровня безопасности
    const ipValidation = this.validateIp(
      stored.ip,
      currentIp,
      securityLevel,
    );
    
    riskScore += ipValidation.riskScore;
    if (ipValidation.details) {
      details.ipValidation = ipValidation.details;
    }

    // Решение на основе risk score
    const valid = this.evaluateRisk(riskScore, securityLevel);

    if (!valid) {
      this.logger.warn(
        `Session validation failed. Risk score: ${riskScore}, ` +
        `Level: ${securityLevel}, Details: ${JSON.stringify(details)}`,
      );
    }

    return {
      valid,
      reason: valid ? undefined : this.getReason(details),
      riskScore,
      details,
    };
  }

  /**
   * Проверяет IP в зависимости от уровня безопасности
   */
  private validateIp(
    storedIp: string,
    currentIp: string,
    level: SecurityLevel,
  ): { riskScore: number; details?: IpValidationDetails } {
    // Точное совпадение - всегда безопасно
    if (storedIp === currentIp) {
      return { riskScore: 0 };
    }

    const details: IpValidationDetails = {
      expected: storedIp,
      current: currentIp,
    };

    switch (level) {
      case SecurityLevel.STRICT:
        // Строгая проверка: IP должен совпадать точно
        return {
          riskScore: 50, // Критично
          details: { ...details, reason: 'Exact IP mismatch (strict mode)' },
        };

      case SecurityLevel.MODERATE:
        // Умеренная проверка: IP должен быть в той же подсети /24
        const sameSubnet = this.isSameSubnet(storedIp, currentIp, 24);
        if (sameSubnet) {
          return {
            riskScore: 10, // Небольшой риск (динамический IP в той же сети)
            details: { ...details, reason: 'IP changed within same subnet', subnet: true },
          };
        }
        return {
          riskScore: 40, // Высокий риск (другая подсеть)
          details: { ...details, reason: 'IP changed to different subnet', subnet: false },
        };

      case SecurityLevel.RELAXED:
        // Мягкая проверка: только логируем, не блокируем
        return {
          riskScore: 5, // Минимальный риск
          details: { ...details, reason: 'IP changed (relaxed mode - allowed)' },
        };

      default:
        return { riskScore: 30 };
    }
  }

  /**
   * Проверяет User-Agent на совпадение (с учётом минорных версий)
   */
  private validateUserAgent(
    storedUa: string,
    currentUa: string,
  ): {
    match: boolean;
    details?: {
      reason?: string;
      stored?: { browser: string; os: string };
      current?: { browser: string; os: string };
    };
  } {
    // Точное совпадение
    if (storedUa === currentUa) {
      return { match: true };
    }

    // Извлекаем основные компоненты (браузер, ОС)
    const storedParts = this.parseUserAgent(storedUa);
    const currentParts = this.parseUserAgent(currentUa);

    // Проверяем браузер и ОС (игнорируем минорные версии)
    const browserMatch = storedParts.browser === currentParts.browser;
    const osMatch = storedParts.os === currentParts.os;

    if (browserMatch && osMatch) {
      return {
        match: true,
        details: { reason: 'Minor version difference allowed' },
      };
    }

    return {
      match: false,
      details: {
        stored: storedParts,
        current: currentParts,
      },
    };
  }

  /**
   * Парсит User-Agent для извлечения браузера и ОС
   */
  private parseUserAgent(ua: string): { browser: string; os: string } {
    const browser = this.extractBrowser(ua);
    const os = this.extractOS(ua);
    return { browser, os };
  }

  private extractBrowser(ua: string): string {
    if (ua.includes('Chrome')) return 'Chrome';
    if (ua.includes('Firefox')) return 'Firefox';
    if (ua.includes('Safari') && !ua.includes('Chrome')) return 'Safari';
    if (ua.includes('Edge')) return 'Edge';
    if (ua.includes('Opera')) return 'Opera';
    return 'Unknown';
  }

  private extractOS(ua: string): string {
    if (ua.includes('Windows')) return 'Windows';
    if (ua.includes('Mac OS')) return 'macOS';
    if (ua.includes('Linux')) return 'Linux';
    if (ua.includes('Android')) return 'Android';
    if (ua.includes('iOS') || ua.includes('iPhone') || ua.includes('iPad')) return 'iOS';
    return 'Unknown';
  }

  /**
   * Проверяет, находятся ли два IP в одной подсети
   */
  private isSameSubnet(ip1: string, ip2: string, prefixLength: number): boolean {
    try {
      const ip1Parts = ip1.split('.').map(Number);
      const ip2Parts = ip2.split('.').map(Number);

      if (ip1Parts.length !== 4 || ip2Parts.length !== 4) {
        return false;
      }

      // Для /24 проверяем первые 3 октета
      if (prefixLength === 24) {
        return (
          ip1Parts[0] === ip2Parts[0] &&
          ip1Parts[1] === ip2Parts[1] &&
          ip1Parts[2] === ip2Parts[2]
        );
      }

      // Для /16 проверяем первые 2 октета
      if (prefixLength === 16) {
        return ip1Parts[0] === ip2Parts[0] && ip1Parts[1] === ip2Parts[1];
      }

      return false;
    } catch {
      return false;
    }
  }

  /**
   * Оценивает риск и принимает решение
   */
  private evaluateRisk(riskScore: number, level: SecurityLevel): boolean {
    switch (level) {
      case SecurityLevel.STRICT:
        return riskScore < 30; // Очень строго
      case SecurityLevel.MODERATE:
        return riskScore < 60; // Умеренно
      case SecurityLevel.RELAXED:
        return riskScore < 80; // Мягко (блокируем только явные атаки)
      default:
        return riskScore < 50;
    }
  }

  /**
   * Формирует человеко-читаемую причину
   */
  private getReason(details: SessionValidationDetails): string {
    if (details.userAgentMismatch) {
      return 'Browser or device changed';
    }
    if (details.ipValidation?.subnet === false) {
      return 'IP address changed to different network';
    }
    if (details.ipValidation) {
      return 'IP address changed';
    }
    return 'Session validation failed';
  }
}
