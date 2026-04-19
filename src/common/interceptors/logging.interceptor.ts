import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest();
    const { method, url, ip, headers } = request;
    const userAgent = headers['user-agent'] || 'Unknown';
    const userId = request.user?.id || 'Anonymous';
    
    const now = Date.now();

    return next.handle().pipe(
      tap({
        next: () => {
          const response = context.switchToHttp().getResponse();
          const { statusCode } = response;
          const responseTime = Date.now() - now;

          // Логируем подозрительные запросы
          if (statusCode >= 400 || responseTime > 5000) {
            this.logger.warn(
              `${method} ${url} ${statusCode} - ${responseTime}ms - User: ${userId} - IP: ${ip} - UA: ${userAgent}`,
            );
          }
        },
        error: (error: unknown) => {
          const responseTime = Date.now() - now;
          const status =
            error && typeof error === 'object' && 'status' in error
              ? Number((error as { status?: number }).status) || 500
              : 500;
          const message = error instanceof Error ? error.message : String(error);
          this.logger.error(
            `${method} ${url} ${status} - ${responseTime}ms - User: ${userId} - IP: ${ip} - Error: ${message}`,
          );
        },
      }),
    );
  }
}
