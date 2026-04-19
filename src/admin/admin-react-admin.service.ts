import { Injectable } from '@nestjs/common';
import { AdminCrudService } from './admin-crud.service.js';
import {
  parseManyReferenceTarget,
  parseReactAdminCollectionQuery,
} from './admin-react-admin-query.js';
import type { ReactAdminPagedPayload } from './admin.types.js';

/**
 * Слой между HTTP query react-admin (ra-data-simple-rest) и {@link AdminCrudService}.
 */
@Injectable()
export class AdminReactAdminService {
  constructor(private readonly crud: AdminCrudService) {}

  async getListFromReactAdminQuery(
    resource: string,
    query: Record<string, unknown>,
  ): Promise<ReactAdminPagedPayload> {
    const { filters, start, end, sortField, sortOrder } = parseReactAdminCollectionQuery(query, {
      legacyRestAsFilters: true,
    });
    const { data, total } = await this.crud.getList(
      resource,
      {
        sort: sortField,
        order: sortOrder,
        skip: start,
        take: end - start,
      },
      filters,
    );
    return { data, total, start, end };
  }

  async getManyReferenceFromReactAdminQuery(
    resource: string,
    query: Record<string, unknown>,
  ): Promise<ReactAdminPagedPayload> {
    const { targetField, targetId } = parseManyReferenceTarget(query);
    const { filters, start, end, sortField, sortOrder } = parseReactAdminCollectionQuery(query, {
      legacyRestAsFilters: false,
    });
    const { data, total } = await this.crud.getManyReference(
      resource,
      targetField,
      targetId,
      {
        sort: sortField,
        order: sortOrder,
        skip: start,
        take: end - start,
      },
      filters,
    );
    return { data, total, start, end };
  }
}
