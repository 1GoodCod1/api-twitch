import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** Минимальный набор методов Prisma delegate для generic CRUD в админке. */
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

interface QueryOptions {
  sort?: string;
  order?: 'ASC' | 'DESC';
  skip?: number;
  take?: number;
}

/**
 * Сервис для работы с админ-панелью
 * Предоставляет универсальный CRUD для всех моделей Prisma
 */
@Injectable()
export class AdminService {
  // Разрешенные модели для админ-панели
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

  // Маппинг имен ресурсов react-admin на модели Prisma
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

  // Поля, запрещённые для записи через generic admin CRUD.
  // Защищает чувствительные данные (токены, роли, privilege escalation).
  private readonly blockedWriteFields: Record<string, readonly string[]> = {
    streamers: ['accessToken', 'refreshToken', 'role', 'tokenExpiresAt', 'userId'],
    users: ['passwordHash', 'role'],
  };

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

  constructor(private readonly prisma: PrismaService) {}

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
    options: QueryOptions,
    filters: Record<string, unknown>,
  ): Promise<{ data: object[]; total: number }> {
    const model = this.getModel(resource);

    const where = this.buildWhereClause(filters);
    const orderBy = options.sort
      ? { [options.sort]: options.order?.toLowerCase() || 'asc' }
      : undefined;

    const [data, total] = await Promise.all([
      model.findMany({
        where,
        orderBy,
        skip: options.skip,
        take: options.take,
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
    const model = this.getModel(resource);

    // Удаляем поля, которые генерируются автоматически
    const { id, createdAt, updatedAt, ...createData } = data;
    const safeData = this.sanitizeWriteData(resource, createData);

    return model.create({
      data: safeData,
    });
  }

  async update(resource: string, id: string, data: Record<string, unknown>) {
    const model = this.getModel(resource);

    // Удаляем поля, которые не должны обновляться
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
    options: QueryOptions,
    filters: Record<string, unknown>,
  ): Promise<{ data: object[]; total: number }> {
    const model = this.getModel(resource);

    const where = {
      ...this.buildWhereClause(filters),
      [targetField]: targetId,
    };

    const orderBy = options.sort
      ? { [options.sort]: options.order?.toLowerCase() || 'asc' }
      : undefined;

    const [data, total] = await Promise.all([
      model.findMany({
        where,
        orderBy,
        skip: options.skip,
        take: options.take,
      }),
      model.count({ where }),
    ]);

    return { data, total };
  }

  /**
   * Построение where clause для фильтрации
   * Поддерживает:
   * - Точное совпадение: field=value
   * - Массив значений (IN): field=[value1, value2] (для getMany)
   * - Поиск по подстроке: field_like=value
   * - Диапазон: field_gte=value, field_lte=value
   */
  private buildWhereClause(filters: Record<string, unknown>): Record<string, unknown> {
    const where: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(filters)) {
      if (value === undefined || value === null || value === '') {
        continue;
      }

      // Search by substring
      if (key.endsWith('_like')) {
        const field = key.replace('_like', '');
        where[field] = {
          contains: value,
          mode: 'insensitive',
        };
      }
      // Greater than or equal
      else if (key.endsWith('_gte')) {
        const field = key.replace('_gte', '');
        const prev = where[field];
        where[field] = {
          ...(typeof prev === 'object' && prev !== null && !Array.isArray(prev)
            ? (prev as Record<string, unknown>)
            : {}),
          gte: value,
        };
      }
      // Less than or equal
      else if (key.endsWith('_lte')) {
        const field = key.replace('_lte', '');
        const prev = where[field];
        where[field] = {
          ...(typeof prev === 'object' && prev !== null && !Array.isArray(prev)
            ? (prev as Record<string, unknown>)
            : {}),
          lte: value,
        };
      }
      // Array of values (for getMany) - use IN operator
      else if (Array.isArray(value)) {
        where[key] = {
          in: value,
        };
      }
      // Exact match
      else {
        where[key] = value;
      }
    }

    return where;
  }
}
