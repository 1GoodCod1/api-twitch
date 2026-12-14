import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { FairnessService } from './fairness.service.js';
import { FairnessController } from './fairness.controller.js';
import { LuckBalanceService } from './luck-balance.service.js';

@Global()
@Module({
  imports: [PrismaModule, RedisModule, AuthModule],
  controllers: [FairnessController],
  providers: [FairnessService, LuckBalanceService],
  exports: [FairnessService, LuckBalanceService],
})
export class FairnessModule {}
