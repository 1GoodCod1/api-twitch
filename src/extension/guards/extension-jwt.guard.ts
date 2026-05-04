import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import jwt from 'jsonwebtoken';
import type { Request } from 'express';
import type { ExtensionJwtPayload } from '../dto/extension-payload.dto.js';

type ExtRequest = Request & { extensionUser: ExtensionJwtPayload };

@Injectable()
export class ExtensionJwtGuard implements CanActivate {
  private readonly secret: Buffer;

  constructor(private readonly config: ConfigService) {
    const raw = this.config.getOrThrow<string>('TWITCH_EXT_SECRET');
    // Twitch Extension Secret is base64-encoded
    this.secret = Buffer.from(raw, 'base64');
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<ExtRequest>();
    const authHeader = req.headers['authorization'];

    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing extension JWT');
    }

    const token = authHeader.slice(7);

    let payload: ExtensionJwtPayload;
    try {
      payload = jwt.verify(token, this.secret, {
        algorithms: ['HS256'],
      }) as ExtensionJwtPayload;
    } catch {
      throw new UnauthorizedException('Invalid extension JWT');
    }

    if (!payload.channel_id) {
      throw new UnauthorizedException('Missing channel_id in JWT');
    }

    req.extensionUser = payload;
    return true;
  }
}
