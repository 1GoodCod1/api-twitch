import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  Res,
  BadRequestException,
  UseInterceptors,
  ClassSerializerInterceptor,
} from '@nestjs/common';
import { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { AdminService } from './admin.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../auth/guards/admin.guard';

/**
 * Admin REST API Controller для React-Admin
 * Реализует стандартные endpoints для CRUD операций
 *
 * Безопасность:
 * - JwtAuthGuard: проверка JWT (cookie streamer_session)
 * - AdminGuard: доступ только для админов (role === ADMIN)
 * - Rate limiting: ограничение количества запросов
 * - Data sanitization: очистка входящих данных
 */
@Controller('admin')
@UseGuards(JwtAuthGuard, AdminGuard)
@UseInterceptors(ClassSerializerInterceptor)
@Throttle({ default: { limit: 100, ttl: 60000 } }) // 100 запросов в минуту
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  /** Параметры списка react-admin (query string). */
  private static asListQuery(query: Record<string, unknown>): Record<string, unknown> {
    return query;
  }

  /**
   * Get list of resources with pagination, sorting, and filtering
   * Query params (ra-data-simple-rest format):
   * - filter: JSON string with filters
   * - range: JSON array [start, end]
   * - sort: JSON array ["field", "ASC|DESC"]
   */
  @Get(':resource')
  async getList(
    @Param('resource') resource: string,
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Парсим параметры формата ra-data-simple-rest
    let filters: Record<string, unknown> = {};
    let start = 0;
    let end = 10;
    let sortField: string | undefined;
    let sortOrder: 'ASC' | 'DESC' | undefined;

    try {
      if (typeof query.filter === 'string') {
        filters = JSON.parse(query.filter) as Record<string, unknown>;
      }
      if (typeof query.range === 'string') {
        const range = JSON.parse(query.range) as number[];
        start = range[0] || 0;
        end = (range[1] || 9) + 1; // range is inclusive, convert to exclusive end
      }
      if (typeof query.sort === 'string') {
        const sort = JSON.parse(query.sort) as [string, 'ASC' | 'DESC'];
        sortField = sort[0];
        sortOrder = sort[1];
      }
    } catch {
      // Fallback to old format if JSON parse fails
      const { _sort, _order, _start, _end, filter, range, sort, ...restFilters } =
        AdminController.asListQuery(query);
      filters = restFilters;
      start = parseInt(String(_start ?? ''), 10) || 0;
      end = parseInt(String(_end ?? ''), 10) || 10;
      sortField = typeof _sort === 'string' ? _sort : undefined;
      sortOrder = typeof _order === 'string' ? (_order as 'ASC' | 'DESC') : undefined;
    }

    const limit = end - start;

    const { data, total } = await this.adminService.getList(
      resource,
      {
        sort: sortField,
        order: sortOrder,
        skip: start,
        take: limit,
      },
      filters,
    );

    // React-admin requires Content-Range header
    res.set('Content-Range', `${resource} ${start}-${end - 1}/${total}`);
    res.set('Access-Control-Expose-Headers', 'Content-Range');
    
    return data;
  }

  /**
   * Get one resource by ID
   */
  @Get(':resource/:id')
  async getOne(
    @Param('resource') resource: string,
    @Param('id') id: string,
  ) {
    return this.adminService.getOne(resource, id);
  }

  /**
   * Create new resource
   */
  @Post(':resource')
  @Throttle({ default: { limit: 20, ttl: 60000 } }) // Более строгие ограничения для создания
  async create(
    @Param('resource') resource: string,
    @Body() data: Record<string, unknown>,
  ) {
    // Валидация входящих данных
    if (!data || typeof data !== 'object') {
      throw new BadRequestException('Invalid data format');
    }
    
    return this.adminService.create(resource, data);
  }

  /**
   * Update resource by ID
   */
  @Put(':resource/:id')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async update(
    @Param('resource') resource: string,
    @Param('id') id: string,
    @Body() data: Record<string, unknown>,
  ) {
    // Валидация входящих данных
    if (!data || typeof data !== 'object') {
      throw new BadRequestException('Invalid data format');
    }
    
    // Проверка формата ID
    if (!id || typeof id !== 'string') {
      throw new BadRequestException('Invalid ID format');
    }
    
    return this.adminService.update(resource, id, data);
  }

  /**
   * Delete resource by ID
   */
  @Delete(':resource/:id')
  @Throttle({ default: { limit: 10, ttl: 60000 } }) // Строгие ограничения для удаления
  async delete(
    @Param('resource') resource: string,
    @Param('id') id: string,
  ) {
    // Проверка формата ID
    if (!id || typeof id !== 'string') {
      throw new BadRequestException('Invalid ID format');
    }
    
    await this.adminService.delete(resource, id);
    return { id };
  }

  /**
   * Get many resources by IDs
   * Query params: id[]=1&id[]=2&id[]=3
   */
  @Get(':resource/many')
  async getMany(
    @Param('resource') resource: string,
    @Query('id') ids: string[],
  ) {
    if (!Array.isArray(ids)) {
      throw new BadRequestException('ids must be an array');
    }
    return this.adminService.getMany(resource, ids);
  }

  /**
   * Get many reference (related resources)
   * Query params similar to getList + target (foreign key field) + id (value)
   */
  @Get(':resource/many-reference')
  async getManyReference(
    @Param('resource') resource: string,
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const targetRaw = query.target;
    const idRaw = query.id;
    const targetField =
      typeof targetRaw === 'string' ? targetRaw : Array.isArray(targetRaw) ? targetRaw[0] : undefined;
    const targetId =
      typeof idRaw === 'string' ? idRaw : Array.isArray(idRaw) ? idRaw[0] : undefined;
    if (!targetField || !targetId) {
      throw new BadRequestException('target and id query parameters are required');
    }

    // Парсим параметры формата ra-data-simple-rest
    let filters: Record<string, unknown> = {};
    let start = 0;
    let end = 10;
    let sortField: string | undefined;
    let sortOrder: 'ASC' | 'DESC' | undefined;

    try {
      if (typeof query.filter === 'string') {
        filters = JSON.parse(query.filter) as Record<string, unknown>;
      }
      if (typeof query.range === 'string') {
        const range = JSON.parse(query.range) as number[];
        start = range[0] || 0;
        end = (range[1] || 9) + 1;
      }
      if (typeof query.sort === 'string') {
        const sort = JSON.parse(query.sort) as [string, 'ASC' | 'DESC'];
        sortField = sort[0];
        sortOrder = sort[1];
      }
    } catch {
      // Fallback to old format
      start = parseInt(String(query._start ?? ''), 10) || 0;
      end = parseInt(String(query._end ?? ''), 10) || 10;
      sortField = typeof query._sort === 'string' ? query._sort : undefined;
      sortOrder = typeof query._order === 'string' ? (query._order as 'ASC' | 'DESC') : undefined;
    }

    const limit = end - start;

    const { data, total } = await this.adminService.getManyReference(
      resource,
      targetField,
      targetId,
      {
        sort: sortField,
        order: sortOrder,
        skip: start,
        take: limit,
      },
      filters,
    );

    res.set('Content-Range', `${resource} ${start}-${end - 1}/${total}`);
    res.set('Access-Control-Expose-Headers', 'Content-Range');
    
    return data;
  }
}
