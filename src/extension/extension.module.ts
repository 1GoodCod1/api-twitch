import { Module } from '@nestjs/common';
import { ExtensionController } from './extension.controller.js';
import { ExtensionOAuthController } from './extension-oauth.controller.js';
import { ExtensionService } from './extension.service.js';
import { ExtensionOAuthService } from './extension-oauth.service.js';
import { ExtensionViewerService } from './extension-viewer.service.js';
import { ExtensionStreamerService } from './extension-streamer.service.js';
import { ExtensionPubSubService } from './extension-pubsub.service.js';
import { ExtensionRedisListenerService } from './extension-redis-listener.service.js';
import { RedisModule } from '../redis/redis.module.js';
import { ExtensionJwtGuard } from './guards/extension-jwt.guard.js';
import { RequireBroadcasterGuard } from './guards/require-broadcaster.guard.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { StreamersModule } from '../streamers/streamers.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { GiveawayWinnersModule } from '../giveaway-winners/giveaway-winners.module.js';
import { RulesEngineModule } from '../rules-engine/rules-engine.module.js';
import { WinnersModule } from '../winners/winners.module.js';
import { GiveawaysModule } from '../giveaways/giveaways.module.js';
import { NotesModule } from '../notes/notes.module.js';

@Module({
  imports: [
    PrismaModule,
    TwitchModule,
    StreamersModule,
    CryptoModule,
    GiveawayWinnersModule,
    RulesEngineModule,
    WinnersModule,
    RedisModule,
    GiveawaysModule,
    NotesModule,
  ],
  controllers: [ExtensionController, ExtensionOAuthController],
  providers: [
    ExtensionService,
    ExtensionOAuthService,
    ExtensionViewerService,
    ExtensionStreamerService,
    ExtensionPubSubService,
    ExtensionRedisListenerService,
    ExtensionJwtGuard,
    RequireBroadcasterGuard,
  ],
  exports: [ExtensionService, ExtensionPubSubService, ExtensionJwtGuard, RequireBroadcasterGuard],
})
export class ExtensionModule {}
