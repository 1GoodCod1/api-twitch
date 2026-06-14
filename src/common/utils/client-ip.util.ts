import type { Request } from 'express';

export function getClientIp(request: Request): string {
  const xff = request.headers['x-forwarded-for'];
  const forwarded = Array.isArray(xff) ? xff[0] : xff?.split(',')[0]?.trim();
  const realIp = request.headers['x-real-ip'];
  const real = Array.isArray(realIp) ? realIp[0] : realIp;
  return forwarded || real || request.socket.remoteAddress || 'unknown';
}
