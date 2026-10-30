import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StreamersModule } from '../streamers/streamers.module.js';
import { DepositsController } from './deposits.controller.js';
import { DepositsService } from './deposits.service.js';

@Module({
  imports: [PrismaModule, StreamersModule],
  controllers: [DepositsController],
  providers: [DepositsService],
})
export class DepositsModule {}
