import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { ExtensionJwtPayload } from '../dto/extension-payload.dto.js';

@Injectable()
export class RequireBroadcasterGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const user = req['extensionUser'] as ExtensionJwtPayload | undefined;

    if (user?.role !== 'broadcaster') {
      throw new ForbiddenException('Broadcaster access required');
    }

    return true;
  }
}
