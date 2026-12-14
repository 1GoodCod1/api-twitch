import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StreamerRole } from '@prisma/client';

export const ADMIN_ROLE: StreamerRole = StreamerRole.ADMIN;

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request.user as
      | {
          id?: unknown;
          role?: unknown;
          twitchChannelId?: unknown;
          twitchUsername?: unknown;
          accessRole?: unknown;
        }
      | undefined;

    if (!user) {
      throw new ForbiddenException('Access denied');
    }

    // Ассистент не может заходить в админку, даже если управляет каналом админа.
    if (user.accessRole === 'ASSISTANT' || request.assistantAccess) {
      throw new ForbiddenException('Assistant cannot access admin panel');
    }

    if (typeof user.twitchChannelId !== 'string' || user.role !== ADMIN_ROLE) {
      throw new ForbiddenException('Admin access required');
    }

    // Если в .env задан ADMIN_TWITCH_IDS, дополнительно сверяем неизменяемый Twitch ID.
    const allowedIds = (this.configService.get<string>('ADMIN_TWITCH_IDS') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (allowedIds.length > 0 && !allowedIds.includes(user.twitchChannelId)) {
      throw new ForbiddenException('Twitch ID is not in ADMIN_TWITCH_IDS');
    }

    return true;
  }
}
