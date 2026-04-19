import { Module } from '@nestjs/common';
import { NotesService } from './notes.service.js';
import { NotesController } from './notes.controller.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { StreamersModule } from '../streamers/streamers.module.js';

@Module({
  imports: [PrismaModule, StreamersModule],
  controllers: [NotesController],
  providers: [NotesService],
  exports: [NotesService],
})
export class NotesModule {}
