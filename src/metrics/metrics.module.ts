import { Global, Module } from '@nestjs/common';
import { PromService } from './prom.service.js';
import { PromController } from './prom.controller.js';

@Global()
@Module({
  controllers: [PromController],
  providers: [PromService],
  exports: [PromService],
})
export class MetricsModule {}
