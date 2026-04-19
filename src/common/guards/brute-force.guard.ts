import {
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
  NotFoundException,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Observable, throwError } from 'rxjs';
import { catchError, tap } from 'rxjs/operators';
import { RedisService } from '../../redis/redis.service.js';

/**
 * Счётчик brute-force увеличивается только при неудачных запросах
 * (4xx/5xx ответах или null/ошибочном результате handler'а).
 * Успешные запросы счётчик не двигают — иначе это был бы обычный rate-limit,
 * и атакующий мог бы «сжечь» легитимный трафик.
 *
 * Использование: `@UseInterceptors(BruteForceGuard)`.
 * Имя оставлено как есть для совместимости с существующими импортами.
 */
@Injectable()
export class BruteForceGuard implements NestInterceptor {
  private readonly MAX_ATTEMPTS = 20;
  private readonly BLOCK_DURATION_SEC = 3600;
  private readonly ATTEMPT_WINDOW_SEC = 600;

  constructor(private redisService: RedisService) {}

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const request = context.switchToHttp().getRequest<Request>();
    const ip = this.getClientIp(request);
    const path = request.route?.path || request.url;

    const blockKey = `brute-force:block:${ip}:${path}`;
    const attemptKey = `brute-force:attempts:${ip}:${path}`;

    if (await this.redisService.exists(blockKey)) {
      throw new HttpException(
        'Too many failed attempts. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return next.handle().pipe(
      tap((value: unknown) => {
        if (this.isFailureValue(value)) {
          void this.registerFailure(attemptKey, blockKey);
        }
      }),
      catchError((err: unknown) => {
        if (this.isFailureError(err)) {
          void this.registerFailure(attemptKey, blockKey);
        }
        return throwError(() => err);
      }),
    );
  }

  private isFailureValue(value: unknown): boolean {
    if (value == null) return true;
    if (typeof value === 'object' && value !== null && 'error' in value) return true;
    if (
      typeof value === 'object' &&
      value !== null &&
      'success' in value &&
      (value as { success: unknown }).success === false
    ) {
      return true;
    }
    return false;
  }

  private isFailureError(err: unknown): boolean {
    if (err instanceof NotFoundException) return true;
    if (err instanceof UnauthorizedException) return true;
    if (err instanceof BadRequestException) return true;
    if (err instanceof HttpException) {
      const status = err.getStatus();
      return status >= 400 && status < 500 && status !== HttpStatus.TOO_MANY_REQUESTS;
    }
    return false;
  }

  private async registerFailure(attemptKey: string, blockKey: string): Promise<void> {
    const count = await this.redisService.incr(attemptKey);
    if (count === 1) {
      await this.redisService.expire(attemptKey, this.ATTEMPT_WINDOW_SEC);
    }
    if (count >= this.MAX_ATTEMPTS) {
      await this.redisService.set(blockKey, '1', this.BLOCK_DURATION_SEC);
    }
  }

  private getClientIp(request: Request): string {
    const xff = request.headers['x-forwarded-for'];
    const forwarded = Array.isArray(xff) ? xff[0] : xff?.split(',')[0]?.trim();
    const realIp = request.headers['x-real-ip'];
    const real = Array.isArray(realIp) ? realIp[0] : realIp;
    return forwarded || real || request.socket.remoteAddress || 'unknown';
  }
}
