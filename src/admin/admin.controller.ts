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
  Req,
  UseInterceptors,
  ClassSerializerInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { AdminCrudService } from './admin-crud.service.js';
import { AdminReactAdminService } from './admin-react-admin.service.js';
import { AdminAuditService, actorFromRequest } from './admin-audit.service.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { AdminGuard } from '../auth/guards/admin.guard.js';

/**
 * Admin REST API Controller для React-Admin
 * Реализует стандартные endpoints для CRUD операций
 *
 * Безопасность:
 * - JwtAuthGuard: проверка JWT (cookie streamer_session)
 * - AdminGuard: доступ только для админов (role === ADMIN)
 * - Rate limiting: ограничение количества запросов
 */
@Controller('admin')
@UseGuards(JwtAuthGuard, AdminGuard)
@UseInterceptors(ClassSerializerInterceptor)
@Throttle({ default: { limit: 100, ttl: 60000 } })
export class AdminController {
  constructor(
    private readonly adminCrud: AdminCrudService,
    private readonly adminReactAdmin: AdminReactAdminService,
    private readonly audit: AdminAuditService,
  ) {}

  private applyReactAdminContentRange(
    res: Response,
    resource: string,
    start: number,
    end: number,
    total: number,
  ): void {
    res.set('Content-Range', `${resource} ${start}-${end - 1}/${total}`);
    res.set('Access-Control-Expose-Headers', 'Content-Range');
  }

  @Get(':resource')
  async getList(
    @Param('resource') resource: string,
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { data, total, start, end } = await this.adminReactAdmin.getListFromReactAdminQuery(
      resource,
      query,
    );
    this.applyReactAdminContentRange(res, resource, start, end, total);
    return data;
  }

  @Get(':resource/many')
  async getMany(@Param('resource') resource: string, @Query('id') ids: string[]) {
    return this.adminCrud.getMany(resource, ids);
  }

  @Get(':resource/many-reference')
  async getManyReference(
    @Param('resource') resource: string,
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { data, total, start, end } =
      await this.adminReactAdmin.getManyReferenceFromReactAdminQuery(resource, query);
    this.applyReactAdminContentRange(res, resource, start, end, total);
    return data;
  }

  @Get(':resource/:id')
  async getOne(@Param('resource') resource: string, @Param('id') id: string) {
    return this.adminCrud.getOne(resource, id);
  }

  @Post(':resource')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async create(@Param('resource') resource: string, @Body() data: Record<string, unknown>) {
    return this.adminCrud.create(resource, data);
  }

  @Put(':resource/:id')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async update(
    @Param('resource') resource: string,
    @Param('id') id: string,
    @Body() data: Record<string, unknown>,
    @Req() req: Request,
  ) {
    const before = (await this.adminCrud.getOne(resource, id)) as Record<string, unknown>;
    const after = (await this.adminCrud.update(resource, id, data)) as Record<string, unknown>;
    const changed = Object.keys(after).filter(
      (k) => k !== 'updatedAt' && JSON.stringify(before[k]) !== JSON.stringify(after[k]),
    );
    await this.audit.log(actorFromRequest(req), {
      action: 'update',
      resource,
      resourceId: id,
      summary: changed.length ? `Изменено: ${changed.join(', ')}` : 'Без изменений',
      before: Object.fromEntries(changed.map((k) => [k, before[k]])),
      after: Object.fromEntries(changed.map((k) => [k, after[k]])),
    });
    return after;
  }

  @Delete(':resource/:id')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async delete(@Param('resource') resource: string, @Param('id') id: string, @Req() req: Request) {
    const before = await this.adminCrud.getOne(resource, id);
    const result = await this.adminCrud.removeResource(resource, id);
    await this.audit.log(actorFromRequest(req), {
      action: 'delete',
      resource,
      resourceId: id,
      summary: 'Запись удалена',
      before,
    });
    return result;
  }
}
