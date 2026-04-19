import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';

export const ADMIN_ROLE = 'ADMIN';

@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    if (!user) {
      throw new ForbiddenException('Access denied');
    }
    if (user.role !== ADMIN_ROLE) {
      throw new ForbiddenException('Admin access required');
    }
    return true;
  }
}
