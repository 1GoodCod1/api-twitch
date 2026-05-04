import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { ExtensionJwtPayload } from '../dto/extension-payload.dto.js';

export const ExtensionUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): ExtensionJwtPayload => {
    const req = ctx.switchToHttp().getRequest();
    return req['extensionUser'] as ExtensionJwtPayload;
  },
);
