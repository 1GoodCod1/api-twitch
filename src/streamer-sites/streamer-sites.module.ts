import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StreamersModule } from '../streamers/streamers.module.js';
import { StreamerSitesController } from './streamer-sites.controller.js';
import { StreamerSitesService } from './streamer-sites.service.js';

@Module({
  imports: [PrismaModule, StreamersModule],
  controllers: [StreamerSitesController],
  providers: [StreamerSitesService],
})
export class StreamerSitesModule {}
