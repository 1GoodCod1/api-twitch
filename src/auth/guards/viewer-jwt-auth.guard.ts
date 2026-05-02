import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { ViewerAuthService } from '../viewer-auth.service.js';

@Injectable()
export class ViewerJwtAuthGuard implements CanActivate {
  constructor(private viewerAuthService: ViewerAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const token = this.viewerAuthService.extractTokenFromCookie(req);

    if (!token) {
      throw new UnauthorizedException('Viewer session missing');
    }

    let payload;
    try {
      payload = this.viewerAuthService.verifySessionToken(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired viewer session');
    }

    const user = await this.viewerAuthService.getViewerProfile(payload.sub);
    req.user = user as never;
    return true;
  }
}
