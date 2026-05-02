import {

  Injectable,

  CanActivate,

  ExecutionContext,

  ForbiddenException,

} from '@nestjs/common';

import { StreamerRole } from '@prisma/client';



/**

 * Маршруты стримерского приложения (отдельно от viewer OAuth/cookie).

 * Используется с JwtAuthGuard: request.user загружается как Streamer с ролью STREAMER или ADMIN.

 */

@Injectable()

export class StreamerGuard implements CanActivate {

  canActivate(context: ExecutionContext): boolean {

    const request = context.switchToHttp().getRequest();

    const user = request.user as { id?: unknown; role?: unknown } | undefined;

    if (

      !user?.id ||

      (user.role !== StreamerRole.STREAMER && user.role !== StreamerRole.ADMIN)

    ) {

      throw new ForbiddenException('Streamer access required');

    }

    return true;

  }

}


