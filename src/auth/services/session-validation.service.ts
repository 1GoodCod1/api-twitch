import { Injectable, Logger } from '@nestjs/common';
import { SessionFingerprint } from './session.service.js';
import UAParser from 'ua-parser-js';

export enum SecurityLevel {
  STRICT = 'strict',       // Exact IP + UA match
  MODERATE = 'moderate',   // Same subnet /24 + UA
  RELAXED = 'relaxed',     // User-Agent only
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
  private readonly uaParser = new UAParser();

  /**
   * Validates session with security level consideration
   */
  validateFingerprint(
    stored: SessionFingerprint,
    currentIp: string,
    currentUserAgent: string,
    securityLevel: SecurityLevel = SecurityLevel.MODERATE,
  ): ValidationResult {
    let riskScore = 0;
    const details: SessionValidationDetails = {};

    // User-Agent validation (mandatory for all levels)
    const uaMatch = this.validateUserAgent(stored.userAgent, currentUserAgent);
    if (!uaMatch.match) {
      riskScore += 50;
      details.userAgentMismatch = {
        expected: stored.userAgent,
        current: currentUserAgent,
      };
    }

    // IP validation based on security level
    const ipValidation = this.validateIp(
      stored.ip,
      currentIp,
      securityLevel,
    );
    
    riskScore += ipValidation.riskScore;
    if (ipValidation.details) {
      details.ipValidation = ipValidation.details;
    }

    // Risk evaluation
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
   * Validates IP based on security level with IPv4 and IPv6 support
   */
  private validateIp(
    storedIp: string,
    currentIp: string,
    level: SecurityLevel,
  ): { riskScore: number; details?: IpValidationDetails } {
    // Exact match is always safe
    if (storedIp === currentIp) {
      return { riskScore: 0 };
    }

    // Validate IP format
    const storedIsValid = this.isValidIp(storedIp);
    const currentIsValid = this.isValidIp(currentIp);

    if (!storedIsValid || !currentIsValid) {
      return {
        riskScore: 30,
        details: {
          expected: storedIp,
          current: currentIp,
          reason: 'Invalid IP format detected',
        },
      };
    }

    const details: IpValidationDetails = {
      expected: storedIp,
      current: currentIp,
    };

    switch (level) {
      case SecurityLevel.STRICT:
        return {
          riskScore: 50, 
          details: { ...details, reason: 'Exact IP mismatch (strict mode)' },
        };

      case SecurityLevel.MODERATE:
        const sameSubnet = this.isSameSubnet(storedIp, currentIp);
        if (sameSubnet) {
          return {
            riskScore: 10,
            details: { ...details, reason: 'IP changed within same subnet', subnet: true },
          };
        }
        return {
          riskScore: 40,
          details: { ...details, reason: 'IP changed to different subnet', subnet: false },
        };

      case SecurityLevel.RELAXED:
        return {
          riskScore: 5, 
          details: { ...details, reason: 'IP changed (relaxed mode - allowed)' },
        };

      default:
        return { riskScore: 30 };
    }
  }

  /**
   * Checks if IP is valid (IPv4 or IPv6)
   */
  private isValidIp(ip: string): boolean {
    if (!ip || typeof ip !== 'string') return false;
    
    // IPv4 validation
    if (this.isValidIpv4(ip)) return true;
    
    // IPv6 validation
    if (this.isValidIpv6(ip)) return true;
    
    return false;
  }

  /**
   * Validates IPv4 address format
   */
  private isValidIpv4(ip: string): boolean {
    const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}$/;
    if (!ipv4Regex.test(ip)) return false;
    
    const parts = ip.split('.');
    return parts.every(part => {
      const num = parseInt(part, 10);
      return num >= 0 && num <= 255;
    });
  }

  /**
   * Validates IPv6 address format (basic validation)
   */
  private isValidIpv6(ip: string): boolean {
    // Simple IPv6 validation - contains : and hex characters
    const ipv6Regex = /^([\da-f]{0,4}:){2,7}[\da-f]{0,4}$/i;
    return ipv6Regex.test(ip);
  }

  /**
   * Checks if two IPs are in the same /24 subnet (IPv4 only)
   */
  private isSameSubnet(ip1: string, ip2: string): boolean {
    try {
      // IPv4 /24 subnet check
      if (this.isValidIpv4(ip1) && this.isValidIpv4(ip2)) {
        const ip1Parts = ip1.split('.').map(Number);
        const ip2Parts = ip2.split('.').map(Number);

        // Compare first 3 octets (/24)
        return (
          ip1Parts[0] === ip2Parts[0] &&
          ip1Parts[1] === ip2Parts[1] &&
          ip1Parts[2] === ip2Parts[2]
        );
      }

      // IPv6 - compare first 64 bits (same /64 network)
      if (this.isValidIpv6(ip1) && this.isValidIpv6(ip2)) {
        return this.isSameIpv6Subnet(ip1, ip2);
      }

      return false;
    } catch {
      return false;
    }
  }

  /**
   * Checks if two IPv6 addresses are in the same /64 subnet
   */
  private isSameIpv6Subnet(ip1: string, ip2: string): boolean {
    try {
      // Expand IPv6 addresses
      const expanded1 = this.expandIpv6(ip1);
      const expanded2 = this.expandIpv6(ip2);

      if (!expanded1 || !expanded2) return false;

      // Compare first 64 bits (4 groups of 16 bits each)
      const groups1 = expanded1.split(':').slice(0, 4);
      const groups2 = expanded2.split(':').slice(0, 4);

      return groups1.join(':') === groups2.join(':');
    } catch {
      return false;
    }
  }

  /**
   * Expands IPv6 address (basic expansion for :: notation)
   */
  private expandIpv6(ip: string): string | null {
    try {
      // This is a simplified expansion - full RFC5952 compliance requires more logic
      if (!ip.includes(':')) return null;

      // If already expanded, return as-is
      if (ip.split(':').length === 8) {
        return ip;
      }

      // Handle :: compression
      if (ip.includes('::')) {
        const [before, after] = ip.split('::');
        const beforeGroups = before ? before.split(':') : [];
        const afterGroups = after ? after.split(':') : [];
        const missingGroups = 8 - beforeGroups.length - afterGroups.length;
        const zeros = Array(missingGroups).fill('0000');
        return [
          ...beforeGroups,
          ...zeros,
          ...afterGroups,
        ].join(':');
      }

      return ip;
    } catch {
      return null;
    }
  }

  /**
   * Validates User-Agent with browser and OS matching
   */
  private validateUserAgent(
    storedUa: string,
    currentUa: string,
  ): {
    match: boolean;
    details?: {
      reason?: string;
      stored?: { browser: string; version: string; os: string };
      current?: { browser: string; version: string; os: string };
    };
  } {
    // Exact match
    if (storedUa === currentUa) {
      return { match: true };
    }

    // Parse both UAs
    const storedParts = this.parseUserAgent(storedUa);
    const currentParts = this.parseUserAgent(currentUa);

    // Check browser and OS (ignore patch version differences)
    const browserMatch = 
      storedParts.browser === currentParts.browser &&
      storedParts.majorVersion === currentParts.majorVersion;
    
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
   * Parses User-Agent using ua-parser-js
   */
  private parseUserAgent(ua: string): {
    browser: string;
    majorVersion: string;
    version: string;
    os: string;
  } {
    try {
      const result = this.uaParser.setUA(ua).getResult();
      
      return {
        browser: result.browser.name || 'Unknown',
        majorVersion: result.browser.major || '0',
        version: result.browser.version || 'Unknown',
        os: result.os.name || 'Unknown',
      };
    } catch {
      return {
        browser: 'Unknown',
        majorVersion: '0',
        version: 'Unknown',
        os: 'Unknown',
      };
    }
  }

  /**
   * Evaluates risk and makes decision
   */
  private evaluateRisk(riskScore: number, level: SecurityLevel): boolean {
    switch (level) {
      case SecurityLevel.STRICT:
        return riskScore < 30;
      case SecurityLevel.MODERATE:
        return riskScore < 60;
      case SecurityLevel.RELAXED:
        return riskScore < 80;
      default:
        return riskScore < 50;
    }
  }

  /**
   * Generates human-readable reason for validation failure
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
