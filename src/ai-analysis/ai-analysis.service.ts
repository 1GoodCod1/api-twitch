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
    const cached = await this.redisService.get(cacheKey);
    
    if (cached) {
      return JSON.parse(cached);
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

    const winFrequency = user.winners.length;
    if (winFrequency > 5) {
      suspiciousFactors.push({
        type: 'high_win_frequency',
        description: `Пользователь выигрывал ${winFrequency} раз`,
        severity: 'high',
      });
      trustScore -= 20;
    }

    const messagesCount = user.chatMessages.length;
    if (messagesCount < 10) {
      suspiciousFactors.push({
        type: 'low_message_activity',
        description: `Низкая активность в чате: ${messagesCount} сообщений`,
        severity: 'medium',
      });
      trustScore -= 15;
    }

    const recentMessages = user.chatMessages.slice(0, 10);
    const messageTimings = recentMessages.map((msg: ChatMessage, idx: number) => {
      if (idx === 0) return 0;
      return msg.timestamp.getTime() - user.chatMessages[idx - 1].timestamp.getTime();
    });

    const avgTiming = messageTimings.reduce((a: number, b: number) => a + b, 0) / messageTimings.length || 0;
    if (avgTiming < 5000 && messagesCount > 5) {
      suspiciousFactors.push({
        type: 'suspicious_message_timing',
        description: 'Сообщения отправляются слишком синхронно',
        severity: 'high',
      });
      trustScore -= 25;
    }

    const accountAge = user.createdAt ? 
      Math.floor((Date.now() - user.createdAt.getTime()) / (1000 * 60 * 60 * 24)) : 0;
    
    if (accountAge < 7) {
      suspiciousFactors.push({
        type: 'new_account',
        description: `Аккаунт создан ${accountAge} дней назад`,
        severity: 'medium',
      });
      trustScore -= 10;
    }

    const participantsCount = user.participants.length;
    const winRate = winFrequency / participantsCount;
    if (winRate > 0.5 && participantsCount > 10) {
      suspiciousFactors.push({
        type: 'suspicious_win_rate',
        description: `Высокий процент побед: ${(winRate * 100).toFixed(1)}%`,
        severity: 'high',
      });
      trustScore -= 20;
    }

    trustScore = Math.max(0, Math.min(100, trustScore));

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

    await this.redisService.set(cacheKey, JSON.stringify(result), 3600);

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
