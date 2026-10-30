import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { CreateDepositDto, PatchDepositDto } from './dto/deposit.dto.js';

type TopupRow = { id: string; amount: number; at: string };
type WithdrawalRow = { id: string; amount: number; who: 'winner' | 'streamer'; at: string };

export type DepositCaseView = {
  id: string;
  winnerId: string | null;
  nick: string;
  site: string;
  currency: 'RUB' | 'USD';
  deposit: number;
  topups: TopupRow[];
  withdrawals: WithdrawalRow[];
  note: string;
  createdAt: string;
};

@Injectable()
export class DepositsService {
  constructor(private prisma: PrismaService) {}

  async list(streamerId: string): Promise<DepositCaseView[]> {
    const rows = await this.prisma.depositCase.findMany({
      where: { streamerId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((row) => this.toView(row));
  }

  async byWinner(streamerId: string, winnerId: string): Promise<DepositCaseView | null> {
    const row = await this.prisma.depositCase.findFirst({
      where: { streamerId, winnerId },
    });
    return row ? this.toView(row) : null;
  }

  async create(streamerId: string, dto: CreateDepositDto): Promise<DepositCaseView> {
    let nick = dto.nick.trim();
    if (dto.winnerId) {
      const winner = await this.prisma.winner.findFirst({
        where: { id: dto.winnerId, streamerId },
        select: { twitchUsername: true },
      });
      if (!winner) throw new NotFoundException('Winner not found');
      const existing = await this.prisma.depositCase.findUnique({ where: { winnerId: dto.winnerId } });
      if (existing) throw new ConflictException('Deposit already exists for this winner');
      if (!nick) nick = winner.twitchUsername;
    }
    if (!nick) throw new NotFoundException('Nick is required');

    const now = new Date().toISOString();
    const row = await this.prisma.depositCase.create({
      data: {
        streamerId,
        winnerId: dto.winnerId ?? null,
        nick,
        site: (dto.site ?? '').trim(),
        currency: dto.currency,
        deposit: new Prisma.Decimal(dto.deposit),
        topups: (dto.topups ?? []).map((row) => ({ id: randomUUID(), amount: row.amount, at: now })),
        withdrawals: (dto.withdrawals ?? []).map((row) => ({
          id: randomUUID(),
          amount: row.amount,
          who: row.who,
          at: now,
        })),
        note: (dto.note ?? '').trim(),
      },
    });
    return this.toView(row);
  }

  async patch(streamerId: string, id: string, dto: PatchDepositDto): Promise<DepositCaseView> {
    const current = await this.prisma.depositCase.findFirst({ where: { id, streamerId } });
    if (!current) throw new NotFoundException('Deposit not found');

    const topups = this.readTopups(current.topups);
    const withdrawals = this.readWithdrawals(current.withdrawals);
    const now = new Date().toISOString();
    if (dto.addTopup != null) topups.push({ id: randomUUID(), amount: dto.addTopup, at: now });
    if (dto.addWithdrawal) {
      withdrawals.push({
        id: randomUUID(),
        amount: dto.addWithdrawal.amount,
        who: dto.addWithdrawal.who,
        at: now,
      });
    }

    const row = await this.prisma.depositCase.update({
      where: { id },
      data: {
        ...(dto.site != null ? { site: dto.site.trim() } : {}),
        ...(dto.note != null ? { note: dto.note.trim() } : {}),
        topups,
        withdrawals,
      },
    });
    return this.toView(row);
  }

  async remove(streamerId: string, id: string): Promise<void> {
    const current = await this.prisma.depositCase.findFirst({ where: { id, streamerId } });
    if (!current) throw new NotFoundException('Deposit not found');
    await this.prisma.depositCase.delete({ where: { id } });
  }

  private toView(row: {
    id: string;
    winnerId: string | null;
    nick: string;
    site: string;
    currency: 'RUB' | 'USD';
    deposit: Prisma.Decimal;
    topups: Prisma.JsonValue;
    withdrawals: Prisma.JsonValue;
    note: string;
    createdAt: Date;
  }): DepositCaseView {
    return {
      id: row.id,
      winnerId: row.winnerId,
      nick: row.nick,
      site: row.site,
      currency: row.currency,
      deposit: Number(row.deposit),
      topups: this.readTopups(row.topups),
      withdrawals: this.readWithdrawals(row.withdrawals),
      note: row.note,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private readTopups(value: Prisma.JsonValue): TopupRow[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const row = item as Record<string, unknown>;
      const amount = Number(row.amount);
      if (!row.id || !Number.isFinite(amount)) return [];
      return [{ id: String(row.id), amount, at: String(row.at ?? '') }];
    });
  }

  private readWithdrawals(value: Prisma.JsonValue): WithdrawalRow[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const row = item as Record<string, unknown>;
      const amount = Number(row.amount);
      if (!row.id || !Number.isFinite(amount)) return [];
      const who = row.who === 'streamer' ? 'streamer' : 'winner';
      return [{ id: String(row.id), amount, who, at: String(row.at ?? '') }];
    });
  }
}
