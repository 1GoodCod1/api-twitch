import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { StreamerRole } from '@prisma/client';

export const ADMIN_ROLE: StreamerRole = StreamerRole.ADMIN;

@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request.user as { id?: unknown; role?: unknown; twitchChannelId?: unknown } | undefined;
    if (!user) {
      throw new ForbiddenException('Access denied');
    }
    // req.user — это Streamer (см. JwtStrategy → validateJwtPayload).
    // Явно сверяем с enum StreamerRole.ADMIN, чтобы при смене payload админка не открылась.
    if (typeof user.twitchChannelId !== 'string' || user.role !== ADMIN_ROLE) {
      throw new ForbiddenException('Admin access required');
    }
    return true;
  }
}
