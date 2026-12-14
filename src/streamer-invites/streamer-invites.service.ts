import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';

export type InviteStatus =
  | { valid: true; expiresAt: Date; used?: boolean }
  | { valid: false; reason: 'not_found' | 'expired' };

const DEFAULT_TTL_DAYS = 7;
const TOKEN_BYTES = 32; // 64 hex chars

@Injectable()
export class StreamerInvitesService {
  private readonly logger = new Logger(StreamerInvitesService.name);

  constructor(private prisma: PrismaService) {}

  async create(opts: { ttlDays?: number; createdByUserId?: string; note?: string | null } = {}) {
    const ttlDays = opts.ttlDays ?? DEFAULT_TTL_DAYS;
    const token = randomBytes(TOKEN_BYTES).toString('hex');
    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
    const invite = await this.prisma.streamerInvite.create({
      data: {
        token,
        expiresAt,
        createdByUserId: opts.createdByUserId ?? null,
        note: opts.note?.trim() ? opts.note.trim().slice(0, 80) : null,
      },
    });
    return { id: invite.id, token, expiresAt };
  }

  async getStatus(token: string): Promise<InviteStatus> {
    const invite = await this.prisma.streamerInvite.findUnique({ where: { token } });
    if (!invite) return { valid: false, reason: 'not_found' };
    if (invite.expiresAt.getTime() < Date.now()) return { valid: false, reason: 'expired' };
    if (!invite.usedAt) return { valid: true, expiresAt: invite.expiresAt };
    return { valid: true, expiresAt: invite.expiresAt, used: true };
  }

  /**
   * Для OAuth: приглашение не истекло; для нового стримера — только неиспользованное;
   * для существующего — незанятое или то, которым он уже зарегистрировался.
   */
  async assertInviteValidForOAuth(token: string, existingStreamerId: string | null): Promise<void> {
    const invite = await this.prisma.streamerInvite.findUnique({ where: { token } });
    const deny = () =>
      new UnauthorizedException('Streamer invite is invalid, expired or already used');
    if (!invite) {
      throw deny();
    }
    const now = Date.now();
    if (invite.expiresAt.getTime() < now) {
      throw deny();
    }
    if (existingStreamerId === null) {
      if (invite.usedAt) {
        throw deny();
      }
      return;
    }
    if (!invite.usedAt) {
      return;
    }
    if (invite.usedByStreamerId === existingStreamerId) {
      return;
    }
    throw deny();
  }

  /**
   * Атомарно бронирует invite под создаваемого стримера.
   * Использовать ВНУТРИ транзакции создания Streamer.
   * Возвращает true если invite валиден и «забронирован».
   */
  async consumeAtomically(
    tx: Pick<PrismaService, 'streamerInvite'>,
    token: string,
  ): Promise<boolean> {
    const now = new Date();
    const res = await tx.streamerInvite.updateMany({
      where: { token, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    return res.count === 1;
  }

  async linkStreamer(
    tx: Pick<PrismaService, 'streamerInvite'>,
    token: string,
    streamerId: string,
  ): Promise<void> {
    await tx.streamerInvite.updateMany({
      where: { token },
      data: { usedByStreamerId: streamerId },
    });
  }

  async list(opts: { onlyActive?: boolean } = {}) {
    const where = opts.onlyActive ? { usedAt: null, expiresAt: { gt: new Date() } } : {};
    return this.prisma.streamerInvite.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async revoke(id: string): Promise<void> {
    await this.prisma.streamerInvite.update({
      where: { id },
      data: { usedAt: new Date() },
    });
  }
}
