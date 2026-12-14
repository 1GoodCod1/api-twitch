import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { AirdropCatalogService } from './airdrop-catalog.service.js';
import { AirdropController } from './airdrop.controller.js';
import { AirdropService } from './airdrop.service.js';

@Module({
  imports: [PrismaModule, RedisModule],
  controllers: [AirdropController],
  providers: [AirdropService, AirdropCatalogService],
  exports: [AirdropCatalogService],
})
export class AirdropModule {}
