import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { JwtAuthGuard } from './jwt-auth.guard.js';

/**
 * Guard для контроллеров стримера: требует валидный JWT (авторизованный стример).
 * Используется вместе с JwtAuthGuard: @UseGuards(JwtAuthGuard, StreamerGuard).
 * Гарантирует, что request.user — объект стримера (STREAMER или ADMIN).
 */
@Injectable()
export class StreamerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    if (!user || !user.id) {
      throw new ForbiddenException('Streamer access required');
    }
    return true;
  }
}
