import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ConfigService } from '@nestjs/config';

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

/** Nest кладёт текст и в message, и в getResponse().message — иначе проверки на подстроку ломаются. */
function getUnauthorizedMessage(ex: UnauthorizedException): string {
  const r = ex.getResponse();
  if (typeof r === 'string') return r;
  if (r && typeof r === 'object' && 'message' in r) {
    const m = (r as { message: unknown }).message;
    if (Array.isArray(m)) return m.map(String).filter(Boolean).join('; ');
    if (typeof m === 'string') return m;
  }
  return typeof ex.message === 'string' ? ex.message : '';
}

@Catch()
export class OAuthExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(OAuthExceptionFilter.name);

  constructor(private configService: ConfigService) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const frontendUrl = this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001';
    const isProd = this.configService.get<boolean>('app.isProd') ?? false;
    const pathname = (req.path || req.originalUrl || '').toLowerCase();
    const isViewerOAuth = pathname.includes('auth/viewer');

    if (exception instanceof UnauthorizedException) {
      const msg = getUnauthorizedMessage(exception);
      const lower = msg.toLowerCase();
      const code = lower.includes('invite') ? 'invite_required' : 'auth_failed';
      this.logger.warn(`OAuth → ${code}: ${msg || '(empty message)'}`);
      let redirect: string;
      if (isViewerOAuth) {
        redirect = `${frontendUrl}/?viewer_error=${code}`;
        if (!isProd && msg) {
          redirect += `&detail=${encodeURIComponent(msg.slice(0, 400))}`;
        }
      } else {
        redirect = `${frontendUrl}/streamer/login?error=${code}`;
        if (!isProd && msg) {
          redirect += `&detail=${encodeURIComponent(msg.slice(0, 400))}`;
        }
      }
      return res.redirect(redirect);
    }

    const ex = asRecord(exception);
    const oauthErr = asRecord(ex?.oauthError);
    const statusCode =
      (typeof oauthErr?.statusCode === 'number' ? oauthErr.statusCode : undefined) ??
      (typeof ex?.status === 'number' ? ex.status : undefined) ??
      (typeof ex?.statusCode === 'number' ? ex.statusCode : undefined);

    const data = oauthErr?.data ?? ex?.data;
    const dataStr = typeof data === 'string' ? data : data != null ? JSON.stringify(data) : '';
    const errMessage =
      (typeof ex?.message === 'string' ? ex.message : undefined) ||
      (typeof exception === 'string' ? exception : '');

    const codeStr = typeof ex?.code === 'string' ? ex.code : undefined;
    const nameStr = typeof ex?.name === 'string' ? ex.name : undefined;

    this.logger.warn(
      `OAuth failed: ${errMessage}` +
        (statusCode != null ? ` [HTTP ${statusCode}]` : '') +
        (codeStr ? ` code=${codeStr}` : '') +
        (dataStr ? ` Twitch response: ${dataStr}` : ''),
    );

    let hint = '';
    if (errMessage && nameStr === 'TokenError') {
      hint = errMessage;
      if (codeStr) hint = `${codeStr}: ${hint}`;
    } else if (dataStr) {
      try {
        const parsed = typeof data === 'object' && data !== null ? data : JSON.parse(dataStr);
        const p = asRecord(parsed);
        const msg =
          (typeof p?.message === 'string' ? p.message : undefined) ||
          (typeof p?.error_description === 'string' ? p.error_description : undefined) ||
          (typeof p?.error === 'string' ? p.error : undefined);
        hint = msg ?? dataStr.slice(0, 200);
      } catch {
        hint = dataStr.toLowerCase().includes('redirect')
          ? 'redirect_uri mismatch'
          : dataStr.slice(0, 200);
      }
    }
    const errorQuery = 'error=oauth_failed' + (hint ? `&hint=${encodeURIComponent(hint)}` : '');
    const fallback = isViewerOAuth
      ? `${frontendUrl}/?viewer_error=oauth_failed` +
        (hint ? `&hint=${encodeURIComponent(hint)}` : '')
      : `${frontendUrl}/streamer/login?${errorQuery}`;
    return res.redirect(fallback);
  }
}
