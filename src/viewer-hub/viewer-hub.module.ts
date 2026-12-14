import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { RulesEngineModule } from '../rules-engine/rules-engine.module.js';
import { ViewerHubController } from './viewer-hub.controller.js';
import { ViewerHubService } from './viewer-hub.service.js';

@Module({
  imports: [PrismaModule, AuthModule, RulesEngineModule],
  controllers: [ViewerHubController],
  providers: [ViewerHubService],
})
export class ViewerHubModule {}
