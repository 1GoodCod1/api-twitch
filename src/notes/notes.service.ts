import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { StreamerNote } from '@prisma/client';
import { CreateNoteDto } from './dto/create-note.dto.js';
import { UpdateNoteDto } from './dto/update-note.dto.js';

@Injectable()
export class NotesService {
  constructor(private prisma: PrismaService) {}

  async create(streamerId: string, createDto: CreateNoteDto): Promise<StreamerNote> {
    const winner = await this.prisma.winner.findUnique({
      where: { id: createDto.winnerId },
      select: { userId: true },
    });
    if (!winner) {
      throw new NotFoundException(`Winner with ID ${createDto.winnerId} not found`);
    }
    return this.prisma.streamerNote.create({
      data: {
        streamerId,
        userId: winner.userId,
        winnerId: createDto.winnerId,
        note: createDto.note,
      },
      include: {
        streamer: true,
        winner: true,
        user: true,
      },
    });
  }

  async findAll(streamerId: string, winnerId?: string): Promise<StreamerNote[]> {
    return this.prisma.streamerNote.findMany({
      where: {
        streamerId,
        ...(winnerId && { winnerId }),
      },
      include: {
        streamer: true,
        winner: true,
        user: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  async findOne(id: string, streamerId?: string): Promise<StreamerNote> {
    const note = await this.prisma.streamerNote.findUnique({
      where: { id },
      include: {
        streamer: true,
        winner: true,
        user: true,
      },
    });

    if (!note) {
      throw new NotFoundException(`Note with ID ${id} not found`);
    }
    if (streamerId != null && note.streamerId !== streamerId) {
      throw new ForbiddenException('You do not have access to this note');
    }

    return note;
  }

  async update(id: string, updateDto: UpdateNoteDto, streamerId: string): Promise<StreamerNote> {
    await this.findOne(id, streamerId);

    return this.prisma.streamerNote.update({
      where: { id },
      data: updateDto,
      include: {
        streamer: true,
        winner: true,
        user: true,
      },
    });
  }

  async delete(id: string, streamerId: string): Promise<void> {
    await this.findOne(id, streamerId);
    await this.prisma.streamerNote.delete({
      where: { id },
    });
  }

  async findByWinner(streamerId: string, winnerId: string): Promise<StreamerNote[]> {
    return this.prisma.streamerNote.findMany({
      where: {
        streamerId,
        winnerId,
      },
      include: {
        streamer: true,
        user: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }
}
