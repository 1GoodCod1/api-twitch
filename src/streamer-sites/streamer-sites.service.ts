import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type StreamerSite } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { CreateStreamerSiteDto, PatchStreamerSiteDto } from './dto/streamer-site.dto.js';

const MAX_SITES = 30;
const FAVICON_MAX_BYTES = 200_000;
const FAVICON_TIMEOUT_MS = 6000;

/**
 * Домен из ссылки стримера. Сервер сам по этой ссылке не ходит (защита от SSRF):
 * иконку берём у сервисов иконок по одному имени домена.
 */
export function siteHostname(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!v || v.length > 300) return null;
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  // Только обычный домен: без IP, localhost и внутренних имён
  if (
    !/^(?=.{4,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/.test(host) &&
    !/^(?=.{4,253}$)([a-z0-9-]{1,63}\.)+xn--[a-z0-9-]{2,59}$/.test(host)
  )
    return null;
  return host;
}

export type StreamerSiteView = {
  id: string;
  name: string;
  url: string;
  logo: string;
  inWheel: boolean;
  sortOrder: number;
};

@Injectable()
export class StreamerSitesService {
  constructor(private prisma: PrismaService) {}

  /** Иконка сайта как data URL. Google, потом DuckDuckGo; маленькие заглушки отбрасываем */
  async favicon(url: unknown): Promise<{ logo: string; source: string; size: number | null }> {
    const host = siteHostname(url);
    if (!host) throw new BadRequestException('Укажите ссылку на сайт, например site.com');
    const sources: Array<[string, string]> = [
      ['google', `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=256`],
      ['duckduckgo', `https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`],
    ];
    for (const [source, src] of sources) {
      try {
        const res = await fetch(src, {
          redirect: 'follow',
          signal: AbortSignal.timeout(FAVICON_TIMEOUT_MS),
        });
        if (!res.ok) continue;
        const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (!type.startsWith('image/')) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        // Стандартный «глобус» Google весит сотни байт — это не лого сайта
        if (buf.length < 200 || buf.length > FAVICON_MAX_BYTES) continue;
        // PNG: ширина из заголовка; совсем мелкие (меньше 24 px) на лого не годятся
        const size = buf[0] === 0x89 && buf.length > 24 ? buf.readUInt32BE(16) : null;
        if (size !== null && size < 24) continue;
        return { logo: `data:${type};base64,${buf.toString('base64')}`, source, size };
      } catch {
        /* следующий источник */
      }
    }
    throw new NotFoundException('У этого сайта не нашлось иконки — загрузите лого файлом');
  }

  async list(streamerId: string): Promise<StreamerSiteView[]> {
    const rows = await this.prisma.streamerSite.findMany({
      where: { streamerId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.map((row) => this.toView(row));
  }

  async create(streamerId: string, dto: CreateStreamerSiteDto): Promise<StreamerSiteView> {
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('Name is required');
    const count = await this.prisma.streamerSite.count({ where: { streamerId } });
    if (count >= MAX_SITES) throw new BadRequestException(`Too many sites (max ${MAX_SITES})`);
    try {
      const row = await this.prisma.streamerSite.create({
        data: {
          streamerId,
          name,
          url: (dto.url ?? '').trim(),
          logo: dto.logo ?? '',
          inWheel: dto.inWheel ?? true,
          sortOrder: count,
        },
      });
      return this.toView(row);
    } catch (error) {
      throw this.mapUnique(error);
    }
  }

  async patch(
    streamerId: string,
    id: string,
    dto: PatchStreamerSiteDto,
  ): Promise<StreamerSiteView> {
    const current = await this.prisma.streamerSite.findFirst({ where: { id, streamerId } });
    if (!current) throw new NotFoundException('Site not found');
    const name = dto.name?.trim();
    if (dto.name !== undefined && !name) throw new BadRequestException('Name is required');
    try {
      const row = await this.prisma.streamerSite.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(dto.url !== undefined ? { url: dto.url.trim() } : {}),
          ...(dto.logo !== undefined ? { logo: dto.logo } : {}),
          ...(dto.inWheel !== undefined ? { inWheel: dto.inWheel } : {}),
          ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        },
      });
      return this.toView(row);
    } catch (error) {
      throw this.mapUnique(error);
    }
  }

  async remove(streamerId: string, id: string): Promise<void> {
    const result = await this.prisma.streamerSite.deleteMany({ where: { id, streamerId } });
    if (result.count === 0) throw new NotFoundException('Site not found');
  }

  private mapUnique(error: unknown): unknown {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return new ConflictException('Site with this name already exists');
    }
    return error;
  }

  private toView(row: StreamerSite): StreamerSiteView {
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      logo: row.logo,
      inWheel: row.inWheel,
      sortOrder: row.sortOrder,
    };
  }
}
