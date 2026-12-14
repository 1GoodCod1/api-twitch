import { BadRequestException } from '@nestjs/common';

/**
 * Парсинг query в формате ra-data-simple-rest для generic admin CRUD.
 */

export type ParsedCollectionQuery = {
  filters: Record<string, unknown>;
  start: number;
  end: number;
  sortField: string | undefined;
  sortOrder: 'ASC' | 'DESC' | undefined;
};

export type ParseCollectionQueryOptions = {
  legacyRestAsFilters: boolean;
};

function firstQueryString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

/**
 * target и id для getManyReference (foreign key + значение).
 */
export function parseManyReferenceTarget(query: Record<string, unknown>): {
  targetField: string;
  targetId: string;
} {
  const targetField = firstQueryString(query.target);
  const targetId = firstQueryString(query.id);
  if (!targetField || !targetId) {
    throw new BadRequestException('target and id query parameters are required');
  }
  return { targetField, targetId };
}

export function parseReactAdminCollectionQuery(
  query: Record<string, unknown>,
  options: ParseCollectionQueryOptions,
): ParsedCollectionQuery {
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
    if (options.legacyRestAsFilters) {
      const {
        _sort,
        _order,
        _start,
        _end,
        filter: _f,
        range: _r,
        sort: _s,
        ...restFilters
      } = query;
      filters = restFilters;
      start = parseInt(String(_start ?? ''), 10) || 0;
      end = parseInt(String(_end ?? ''), 10) || 10;
      sortField = typeof _sort === 'string' ? _sort : undefined;
      sortOrder = typeof _order === 'string' ? (_order as 'ASC' | 'DESC') : undefined;
    } else {
      start = parseInt(String(query._start ?? ''), 10) || 0;
      end = parseInt(String(query._end ?? ''), 10) || 10;
      sortField = typeof query._sort === 'string' ? query._sort : undefined;
      sortOrder = typeof query._order === 'string' ? (query._order as 'ASC' | 'DESC') : undefined;
    }
  }

  return { filters, start, end, sortField, sortOrder };
}
