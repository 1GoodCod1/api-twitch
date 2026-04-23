import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { AIAnalysis, AIRecommendation, Prisma, type ChatMessage } from '@prisma/client';

export interface SuspiciousFactor {
  type: string;
  description: string;
  severity: 'low' | 'medium' | 'high';
}

export interface AnalysisResult {
  trustScore: number;
  suspiciousFactors: SuspiciousFactor[];
  recommendation: AIRecommendation;
}

@Injectable()
export class AiAnalysisService {
  constructor(
    private prisma: PrismaService,
    private redisService: RedisService,
  ) {}

  async analyzeUser(userId: string, winnerId?: string): Promise<AnalysisResult> {
    const cacheKey = winnerId ? `ai:analysis:${userId}:${winnerId}` : `ai:analysis:${userId}`;
    
    try {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (error) {
      // Log cache miss but continue with analysis
      console.error(`Cache lookup failed for ${cacheKey}:`, error);
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        winners: true,
        chatMessages: {
          orderBy: { timestamp: 'desc' },
          take: 100,
        },
        participants: true,
      },
    });

    if (!user) {
      throw new Error('User not found');
    }

    const suspiciousFactors: SuspiciousFactor[] = [];
    let trustScore = 100;

    // Win frequency analysis
    const winFrequency = user.winners.length;
    if (winFrequency > 5) {
      suspiciousFactors.push({
        type: 'high_win_frequency',
        description: `User won ${winFrequency} times`,
        severity: 'high',
      });
      trustScore -= 20;
    }

    // Chat activity analysis
    const messagesCount = user.chatMessages.length;
    if (messagesCount < 10) {
      suspiciousFactors.push({
        type: 'low_message_activity',
        description: `Low chat activity: ${messagesCount} messages`,
        severity: 'medium',
      });
      trustScore -= 15;
    }

    // Message timing analysis - FIX: handle empty array
    if (messagesCount > 1) {
      const recentMessages = user.chatMessages.slice(0, 10);
      const messageTimings: number[] = [];

      for (let idx = 1; idx < recentMessages.length; idx++) {
        const currentTime = recentMessages[idx].timestamp.getTime();
        const prevTime = recentMessages[idx - 1].timestamp.getTime();
        messageTimings.push(currentTime - prevTime);
      }

      // Only check timing if we have valid data
      if (messageTimings.length > 0) {
        const avgTiming = messageTimings.reduce((a: number, b: number) => a + b, 0) / messageTimings.length;
        
        // Check for suspicious timing (messages sent too quickly, every 5 seconds or less)
        if (avgTiming < 5000 && messagesCount > 5) {
          suspiciousFactors.push({
            type: 'suspicious_message_timing',
            description: 'Messages sent in rapid succession',
            severity: 'high',
          });
          trustScore -= 25;
        }
      }
    }

    // Account age analysis
    const accountAge = user.createdAt ? 
      Math.floor((Date.now() - user.createdAt.getTime()) / (1000 * 60 * 60 * 24)) : 0;
    
    if (accountAge < 7) {
      suspiciousFactors.push({
        type: 'new_account',
        description: `Account created ${accountAge} days ago`,
        severity: 'medium',
      });
      trustScore -= 10;
    }

    // Win rate analysis
    const participantsCount = user.participants.length;
    if (participantsCount > 0) {
      const winRate = winFrequency / participantsCount;
      if (winRate > 0.5 && participantsCount > 10) {
        suspiciousFactors.push({
          type: 'suspicious_win_rate',
          description: `High win percentage: ${(winRate * 100).toFixed(1)}%`,
          severity: 'high',
        });
        trustScore -= 20;
      }
    }

    // Clamp trust score to 0-100 range
    trustScore = Math.max(0, Math.min(100, trustScore));

    // Determine recommendation based on trust score
    let recommendation: AIRecommendation;
    if (trustScore >= 70) {
      recommendation = AIRecommendation.OK;
    } else if (trustScore >= 40) {
      recommendation = AIRecommendation.WARN;
    } else {
      recommendation = AIRecommendation.BLOCK;
    }

    const result: AnalysisResult = {
      trustScore,
      suspiciousFactors,
      recommendation,
    };

    // Cache the result
    try {
      await this.redisService.set(cacheKey, JSON.stringify(result), 3600);
    } catch (error) {
      console.error(`Failed to cache analysis for ${cacheKey}:`, error);
      // Continue even if cache fails
    }

    // Store analysis in database if winnerId provided
    if (winnerId) {
      await this.prisma.aIAnalysis.upsert({
        where: { winnerId },
        update: {
          trustScore,
          suspiciousFactors: suspiciousFactors as unknown as Prisma.InputJsonValue,
          recommendation,
        },
        create: {
          userId,
          winnerId,
          trustScore,
          suspiciousFactors: suspiciousFactors as unknown as Prisma.InputJsonValue,
          recommendation,
        },
      });
    }

    return result;
  }

  async getAnalysis(userId: string, winnerId?: string): Promise<AIAnalysis | null> {
    if (winnerId) {
      return this.prisma.aIAnalysis.findUnique({
        where: { winnerId },
        include: { user: true, winner: true },
      });
    }

    return this.prisma.aIAnalysis.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { user: true, winner: true },
    });
  }
}
