import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

/** Minimal Prisma delegate interface for generic CRUD in admin */
type PrismaModelDelegate = {
  findMany: (args: object) => Promise<object[]>;
  findUnique: (args: object) => Promise<object | null>;
  create: (args: object) => Promise<object>;
  update: (args: object) => Promise<object>;
  delete: (args: object) => Promise<object>;
  count: (args: object) => Promise<number>;
};

function isPrismaRecordNotFoundError(
  error: unknown,
): error is { code: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'P2025'
  );
}

export interface AdminListQueryOptions {
  sort?: string;
  order?: 'ASC' | 'DESC';
  skip?: number;
  take?: number;
}

/** Max page size for react-admin - prevents DoS via range=[0, 1e6] */
export const ADMIN_MAX_PAGE_SIZE = 200;

/** Max skip value - prevents O(n) database scans */
export const ADMIN_MAX_SKIP = 100000;

/**
 * Universal CRUD for allowed Prisma models
 */
@Injectable()
export class AdminCrudService {
  private readonly allowedModels = [
    'user',
    'streamer',
    'giveaway',
    'giveawayRule',
    'participant',
    'winner',
    'streamerNote',
    'chatMessage',
    'aIAnalysis',
  ];

  private readonly resourceMapping: Record<string, string> = {
    users: 'user',
    streamers: 'streamer',
    giveaways: 'giveaway',
    giveawayRules: 'giveawayRule',
    participants: 'participant',
    winners: 'winner',
    streamerNotes: 'streamerNote',
    chatMessages: 'chatMessage',
    aiAnalysis: 'aIAnalysis',
  };

  private readonly blockedWriteFields: Record<string, readonly string[]> = {
    streamers: ['accessToken', 'refreshToken', 'role', 'tokenExpiresAt', 'userId'],
    users: ['passwordHash', 'role'],
  };

  /**
   * Allowed sort fields per resource - whitelist prevents DoS via arbitrary fields
   */
  private readonly allowedSortFields: Record<string, readonly string[]> = {
    users: ['id', 'twitchUserId', 'twitchUsername', 'email', 'createdAt', 'updatedAt'],
    streamers: ['id', 'twitchChannelName', 'twitchUsername', 'role', 'isActive', 'createdAt', 'updatedAt'],
    giveaways: ['id', 'streamerId', 'type', 'title', 'status', 'startedAt', 'endedAt', 'createdAt', 'updatedAt'],
    giveawayRules: ['id', 'streamerId', 'giveawayId', 'createdAt', 'updatedAt'],
    participants: ['id', 'giveawayId', 'userId', 'twitchUsername', 'entryWeight', 'isEligible', 'entryTimestamp', 'createdAt'],
    winners: ['id', 'giveawayId', 'userId', 'streamerId', 'twitchUsername', 'status', 'wonAt', 'createdAt', 'updatedAt'],
    streamerNotes: ['id', 'streamerId', 'winnerId', 'userId', 'createdAt', 'updatedAt'],
    chatMessages: ['id', 'userId', 'giveawayId', 'twitchUsername', 'channelId', 'timestamp'],
    aiAnalysis: ['id', 'userId', 'winnerId', 'trustScore', 'recommendation', 'createdAt', 'updatedAt'],
  };

  /**
   * Allowed filter fields per resource - whitelist prevents query injection
   */
  private readonly allowedFilterFields: Record<string, readonly string[]> = {
    users: ['id', 'twitchUserId', 'twitchUsername', 'email', 'createdAt', 'updatedAt'],
    streamers: ['id', 'twitchChannelName', 'twitchUsername', 'role', 'isActive', 'createdAt', 'updatedAt'],
    giveaways: ['id', 'streamerId', 'type', 'title', 'status', 'startedAt', 'endedAt', 'createdAt', 'updatedAt'],
    giveawayRules: ['id', 'streamerId', 'giveawayId', 'createdAt', 'updatedAt'],
    participants: ['id', 'giveawayId', 'userId', 'twitchUsername', 'isEligible', 'createdAt'],
    winners: ['id', 'giveawayId', 'userId', 'streamerId', 'twitchUsername', 'status', 'wonAt', 'createdAt', 'updatedAt'],
    streamerNotes: ['id', 'streamerId', 'winnerId', 'userId', 'createdAt', 'updatedAt'],
    chatMessages: ['id', 'userId', 'giveawayId', 'twitchUsername', 'channelId', 'timestamp'],
    aiAnalysis: ['id', 'userId', 'winnerId', 'trustScore', 'recommendation', 'createdAt', 'updatedAt'],
  };

  private buildOrderBy(
    resource: string,
    sort: string | undefined,
    order: 'ASC' | 'DESC' | undefined,
  ): Record<string, 'asc' | 'desc'> | undefined {
    if (!sort) return undefined;
    const allowed = this.allowedSortFields[resource];
    if (!allowed || !allowed.includes(sort)) return undefined;
    return { [sort]: order?.toLowerCase() === 'desc' ? 'desc' : 'asc' };
  }

  private clampTake(take: number | undefined): number | undefined {
    if (take === undefined) return undefined;
    if (!Number.isFinite(take) || take <= 0) return undefined;
    return Math.min(Math.floor(take), ADMIN_MAX_PAGE_SIZE);
  }

  private clampSkip(skip: number | undefined): number | undefined {
    if (skip === undefined) return undefined;
    if (!Number.isFinite(skip) || skip < 0) return undefined;
    return Math.min(Math.floor(skip), ADMIN_MAX_SKIP);
  }

  constructor(private readonly prisma: PrismaService) {}

  private sanitizeWriteData(
    resource: string,
    data: Record<string, unknown>,
  ): Record<string, unknown> {
    const blocked = this.blockedWriteFields[resource];
    if (!blocked || blocked.length === 0) return data;
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (blocked.includes(key)) continue;
      sanitized[key] = value;
    }
    return sanitized;
  }

  private assertRequestBody(data: unknown): asserts data is Record<string, unknown> {
    if (!data || typeof data !== 'object') {
      throw new BadRequestException('Invalid data format');
    }
  }

  private assertResourceId(id: string): void {
    if (!id || typeof id !== 'string') {
      throw new BadRequestException('Invalid ID format');
    }
  }

  private assertIdsQuery(ids: unknown): asserts ids is string[] {
    if (!Array.isArray(ids)) {
      throw new BadRequestException('ids must be an array');
    }
  }

  private getModel(resource: string): PrismaModelDelegate {
    const modelName = this.resourceMapping[resource] || resource;

    if (!this.allowedModels.includes(modelName)) {
      throw new BadRequestException(`Resource ${resource} is not allowed`);
    }

    const delegate = (this.prisma as unknown as Record<string, PrismaModelDelegate | undefined>)[
      modelName
    ];

    if (!delegate) {
      throw new NotFoundException(`Model ${modelName} not found`);
    }

    return delegate;
  }

  async getList(
    resource: string,
    options: AdminListQueryOptions,
    filters: Record<string, unknown>,
  ): Promise<{ data: object[]; total: number }> {
    const model = this.getModel(resource);

    const where = this.buildWhereClause(resource, filters);
    const orderBy = this.buildOrderBy(resource, options.sort, options.order);

    const [data, total] = await Promise.all([
      model.findMany({
        where,
        orderBy,
        skip: this.clampSkip(options.skip),
        take: this.clampTake(options.take),
      }),
      model.count({ where }),
    ]);

    return { data, total };
  }

  async getOne(resource: string, id: string) {
    const model = this.getModel(resource);

    const record = await model.findUnique({
      where: { id },
    });

    if (!record) {
      throw new NotFoundException(`${resource} with id ${id} not found`);
    }

    return record;
  }

  async create(resource: string, data: Record<string, unknown>) {
    this.assertRequestBody(data);
    const model = this.getModel(resource);

    const { id, createdAt, updatedAt, ...createData } = data;
    const safeData = this.sanitizeWriteData(resource, createData);

    return model.create({
      data: safeData,
    });
  }

  async update(resource: string, id: string, data: Record<string, unknown>) {
    this.assertRequestBody(data);
    this.assertResourceId(id);
    const model = this.getModel(resource);

    const { id: _id, createdAt, updatedAt, ...updateData } = data;
    const safeData = this.sanitizeWriteData(resource, updateData);

    try {
      return await model.update({
        where: { id },
        data: safeData,
      });
    } catch (error: unknown) {
      if (isPrismaRecordNotFoundError(error)) {
        throw new NotFoundException(`${resource} with id ${id} not found`);
      }
      throw error;
    }
  }

  async delete(resource: string, id: string) {
    this.assertResourceId(id);
    const model = this.getModel(resource);

    try {
      await model.delete({
        where: { id },
      });
    } catch (error: unknown) {
      if (isPrismaRecordNotFoundError(error)) {
        throw new NotFoundException(`${resource} with id ${id} not found`);
      }
      throw error;
    }
  }

  async getMany(resource: string, ids: string[]) {
    this.assertIdsQuery(ids);
    const model = this.getModel(resource);

    return model.findMany({
      where: {
        id: {
          in: ids,
        },
      },
    });
  }

  async getManyReference(
    resource: string,
    targetField: string,
    targetId: string,
    options: AdminListQueryOptions,
    filters: Record<string, unknown>,
  ): Promise<{ data: object[]; total: number }> {
    const model = this.getModel(resource);

    const where = {
      ...this.buildWhereClause(resource, filters),
      [targetField]: targetId,
    };

    const orderBy = this.buildOrderBy(resource, options.sort, options.order);

    const [data, total] = await Promise.all([
      model.findMany({
        where,
        orderBy,
        skip: this.clampSkip(options.skip),
        take: this.clampTake(options.take),
      }),
      model.count({ where }),
    ]);

    return { data, total };
  }

  async removeResource(resource: string, id: string): Promise<{ id: string }> {
    await this.delete(resource, id);
    return { id };
  }

  private buildWhereClause(resource: string, filters: Record<string, unknown>): Record<string, unknown> {
    const where: Record<string, unknown> = {};
    const allowedFields = this.allowedFilterFields[resource] || [];

    for (const [key, value] of Object.entries(filters)) {
      if (value === undefined || value === null || value === '') {
        continue;
      }

      // Extract base field name (remove operators like _like, _gte, _lte)
      const fieldMatch = key.match(/^([a-zA-Z0-9_]+?)(?:_like|_gte|_lte)?$/);
      const baseField = fieldMatch ? fieldMatch[1] : key;

      // Whitelist check - only allow fields in allowedFields
      if (!allowedFields.includes(baseField)) {
        continue;
      }

      if (key.endsWith('_like')) {
        const field = key.replace('_like', '');
        where[field] = {
          contains: value,
          mode: 'insensitive',
        };
      } else if (key.endsWith('_gte')) {
        const field = key.replace('_gte', '');
        const prev = where[field];
        where[field] = {
          ...(typeof prev === 'object' && prev !== null && !Array.isArray(prev)
            ? (prev as Record<string, unknown>)
            : {}),
          gte: value,
        };
      } else if (key.endsWith('_lte')) {
        const field = key.replace('_lte', '');
        const prev = where[field];
        where[field] = {
          ...(typeof prev === 'object' && prev !== null && !Array.isArray(prev)
            ? (prev as Record<string, unknown>)
            : {}),
          lte: value,
        };
      } else if (Array.isArray(value)) {
        where[key] = {
          in: value,
        };
      } else {
        where[key] = value;
      }
    }

    return where;
  }
}
