import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  ParseUUIDPipe,
  Query,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { StreamerGuard } from '../auth/guards/streamer.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequireAssistantPermission } from '../auth/decorators/require-assistant-permission.decorator.js';
import { NotesService } from './notes.service.js';
import { CreateNoteDto } from './dto/create-note.dto.js';
import { UpdateNoteDto } from './dto/update-note.dto.js';
import type { Streamer } from '@prisma/client';
import { StreamersService } from '../streamers/streamers.service.js';

@Controller('notes')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class NotesController {
  constructor(
    private notesService: NotesService,
    private streamersService: StreamersService,
  ) {}

  @Post()
  @RequireAssistantPermission('manageDeposits')
  async create(@CurrentUser() streamer: Streamer, @Body() createDto: CreateNoteDto) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.notesService.create(streamer.id, createDto);
  }

  @Get()
  async findAll(@CurrentUser() streamer: Streamer, @Query('winnerId') winnerId?: string) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.notesService.findAll(streamer.id, winnerId);
  }

  @Get('winner/:winnerId')
  async findByWinner(
    @CurrentUser() streamer: Streamer,
    @Param('winnerId', ParseUUIDPipe) winnerId: string,
  ) {
    await this.streamersService.ensureStreamer(streamer.id);
    return this.notesService.findByWinner(streamer.id, winnerId);
  }

  @Get(':id')
  async findOne(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    return this.notesService.findOne(id, streamer.id);
  }

  @Patch(':id')
  @RequireAssistantPermission('manageDeposits')
  async update(
    @CurrentUser() streamer: Streamer,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateDto: UpdateNoteDto,
  ) {
    return this.notesService.update(id, updateDto, streamer.id);
  }

  @Delete(':id')
  @RequireAssistantPermission('manageDeposits')
  async remove(@CurrentUser() streamer: Streamer, @Param('id', ParseUUIDPipe) id: string) {
    await this.notesService.delete(id, streamer.id);
    return { message: 'Note deleted successfully' };
  }
}
