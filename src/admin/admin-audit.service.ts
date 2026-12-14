import { Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';

/** Кто совершает действие в админке (из req.user). */
export interface AdminActor {
  id: string;
  twitchId: string;
  name: string;
  ip: string | null;
  userAgent: string | null;
}

export interface AuditEntryInput {
  action: string;
  resource: string;
  resourceId?: string | null;
  summary?: string | null;
  before?: unknown;
  after?: unknown;
}

/** Поля, которые никогда не попадают в журнал. */
const SECRET_KEYS = new Set(['accessToken', 'refreshToken', 'passwordHash', 'token', 'serverSeed']);

function scrub(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') return value as Prisma.InputJsonValue;
  const json = JSON.parse(
    JSON.stringify(value, (key, v) => (SECRET_KEYS.has(key) ? '[скрыто]' : v)),
  ) as Prisma.InputJsonValue;
  return json;
}

export function actorFromRequest(req: Request): AdminActor {
  const user = (req.user ?? {}) as {
    id?: unknown;
    twitchChannelId?: unknown;
    twitchUsername?: unknown;
    twitchChannelName?: unknown;
  };
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    (typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : undefined) || req.ip || null;
  const ua = req.headers['user-agent'];
  return {
    id: typeof user.id === 'string' ? user.id : 'unknown',
    twitchId: typeof user.twitchChannelId === 'string' ? user.twitchChannelId : '',
    name:
      (typeof user.twitchUsername === 'string' && user.twitchUsername) ||
      (typeof user.twitchChannelName === 'string' && user.twitchChannelName) ||
      'admin',
    ip,
    userAgent: typeof ua === 'string' ? ua.slice(0, 300) : null,
  };
}

@Injectable()
export class AdminAuditService {
  private readonly logger = new Logger(AdminAuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Запись в журнал. Ошибка записи не должна ломать само действие — только логируется. */
  async log(actor: AdminActor, entry: AuditEntryInput): Promise<void> {
    try {
      await this.prisma.adminAuditLog.create({
        data: {
          actorId: actor.id,
          actorTwitchId: actor.twitchId,
          actorName: actor.name,
          action: entry.action,
          resource: entry.resource,
          resourceId: entry.resourceId ?? null,
          summary: entry.summary ?? null,
          before: scrub(entry.before),
          after: scrub(entry.after),
          ip: actor.ip,
          userAgent: actor.userAgent,
        },
      });
    } catch (error) {
      this.logger.error(
        `Не удалось записать действие админа ${entry.action} ${entry.resource}/${entry.resourceId ?? ''}`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async list(opts: {
    resource?: string;
    resourceId?: string;
    actorId?: string;
    action?: string;
    search?: string;
    page?: number;
    perPage?: number;
  }) {
    const perPage = Math.min(100, Math.max(1, opts.perPage ?? 30));
    const page = Math.max(1, opts.page ?? 1);
    const where: Prisma.AdminAuditLogWhereInput = {
      ...(opts.resource ? { resource: opts.resource } : {}),
      ...(opts.resourceId ? { resourceId: opts.resourceId } : {}),
      ...(opts.actorId ? { actorId: opts.actorId } : {}),
      ...(opts.action ? { action: opts.action } : {}),
      ...(opts.search
        ? {
            OR: [
              { summary: { contains: opts.search, mode: 'insensitive' } },
              { actorName: { contains: opts.search, mode: 'insensitive' } },
              { resourceId: { contains: opts.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.adminAuditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.adminAuditLog.count({ where }),
    ]);
    return { items, total, page, perPage };
  }
}
