import type { NextFunction, Request, Response } from 'express';
import type { PromService } from './prom.service.js';

export function createHttpMetricsMiddleware(prom: PromService) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const start = process.hrtime.bigint();
    res.once('finish', () => {
      const routePath = req.route?.path;
      const route =
        typeof routePath === 'string' ? `${req.baseUrl || ''}${routePath}` : '<unmatched>';
      if (route === '/metrics') return;
      const durationSec = Number(process.hrtime.bigint() - start) / 1e9;
      prom.observeHttp(req.method, route, res.statusCode, durationSec);
    });
    next();
  };
}
