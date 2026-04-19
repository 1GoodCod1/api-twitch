import { Module } from '@nestjs/common';
import { StreamersService } from './streamers.service.js';
import { StreamersController } from './streamers.controller.js';
import { PrismaModule } from '../prisma/prisma.module.js';

@Module({
  imports: [PrismaModule],
  controllers: [StreamersController],
  providers: [StreamersService],
  exports: [StreamersService],
})
export class StreamersModule {}
