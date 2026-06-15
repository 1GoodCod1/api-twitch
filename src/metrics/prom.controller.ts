import { Controller, Get, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { SkipThrottle } from '@nestjs/throttler';
import { PromService } from './prom.service.js';

@Controller()
export class PromController {
  constructor(private readonly prom: PromService) {}

  @SkipThrottle()
  @Get('metrics')
  async metrics(@Req() req: Request, @Res() res: Response): Promise<void> {
    const token = process.env.METRICS_TOKEN;
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.status(403).end();
      return;
    }
    res.setHeader('Content-Type', this.prom.contentType);
    res.send(await this.prom.render());
  }
}
