import { Module, forwardRef } from '@nestjs/common';
import { AiAnalysisService } from './ai-analysis.service.js';
import { AiAnalysisController } from './ai-analysis.controller.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { WinnersModule } from '../winners/winners.module.js';

@Module({
  imports: [PrismaModule, RedisModule, forwardRef(() => WinnersModule)],
  controllers: [AiAnalysisController],
  providers: [AiAnalysisService],
  exports: [AiAnalysisService],
})
export class AiAnalysisModule {}
