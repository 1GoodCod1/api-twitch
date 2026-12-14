import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { StreamerRole } from '@prisma/client';
import {
  STREAMER_ASSISTANT_PERM_KEY,
  type RequiredAssistantPermission,
} from '../decorators/require-assistant-permission.decorator.js';
import type {
  AssistantPermissions,
  SessionAssistantActor,
} from '../types/streamer-access-jwt.types.js';

const PERM_LABELS: Record<keyof AssistantPermissions, string> = {
  manageGiveaways: 'управление розыгрышами, победителями и рероллами',
  manageDeposits: 'запись депозитов, сайтов и заметок победителям',
  manageBot: 'изменение настроек чат-бота канала',
  manageBlocklist: 'управление блок-листом канала',
};

/**
 * Маршруты стримерского приложения (отдельно от viewer OAuth/cookie).
 * Поддерживает как владельца канала (OWNER), так и единственного закреплённого по Twitch ID ассистента (ASSISTANT) с проверкой живых прав!
 */
@Injectable()
export class StreamerGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request.user as
      | {
          id?: unknown;
          role?: unknown;
          __sessionActor?: SessionAssistantActor;
        }
      | undefined;

    if (!user?.id || (user.role !== StreamerRole.STREAMER && user.role !== StreamerRole.ADMIN)) {
      throw new ForbiddenException('Streamer access required');
    }

    const actor = user.__sessionActor;
    if (actor?.isAssistant) {
      const requiredPerm = this.reflector.getAllAndOverride<
        RequiredAssistantPermission | undefined
      >(STREAMER_ASSISTANT_PERM_KEY, [context.getHandler(), context.getClass()]);

      if (requiredPerm === 'ownerOnly') {
        throw new ForbiddenException(
          'Это действие доступно только самому владельцу канала (стримеру)',
        );
      }

      if (requiredPerm && !actor.permissions[requiredPerm]) {
        throw new ForbiddenException(
          `Стример отключил для ассистента право на ${PERM_LABELS[requiredPerm]}`,
        );
      }
    }

    return true;
  }
}
