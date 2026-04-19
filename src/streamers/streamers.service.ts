import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { Streamer, Prisma } from '@prisma/client';

@Injectable()
export class StreamersService {
  constructor(private prisma: PrismaService) {}

  async findById(id: string): Promise<Streamer | null> {
    return this.prisma.streamer.findUnique({
      where: { id },
    });
  }

  async findByUserId(userId: string): Promise<Streamer | null> {
    return this.prisma.streamer.findUnique({
      where: { userId },
    });
  }

  async findByTwitchChannelId(twitchChannelId: string): Promise<Streamer | null> {
    if (twitchChannelId == null || twitchChannelId === '') {
      return null;
    }
    return this.prisma.streamer.findUnique({
      where: { twitchChannelId },
    });
  }

  async findByTwitchUsername(twitchUsername: string): Promise<Streamer | null> {
    return this.prisma.streamer.findFirst({
      where: { twitchUsername },
    });
  }

  async create(data: Prisma.StreamerCreateInput): Promise<Streamer> {
    return this.prisma.streamer.create({
      data,
    });
  }

  async update(id: string, data: Prisma.StreamerUpdateInput): Promise<Streamer> {
    return this.prisma.streamer.update({
      where: { id },
      data,
    });
  }

  async ensureStreamer(streamerId: string): Promise<Streamer> {
    const streamer = await this.findById(streamerId);
    if (!streamer) {
      throw new NotFoundException('Streamer not found');
    }
    return streamer;
  }
}
