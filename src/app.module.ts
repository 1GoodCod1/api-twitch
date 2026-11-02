import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { BullModule } from '@nestjs/bull';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './auth/auth.module.js';
import { ThrottlerSkipAuthGuard } from './auth/guards/throttler-skip-auth.guard.js';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor.js';
import { CryptoModule } from './common/crypto/crypto.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { RedisModule } from './redis/redis.module.js';
import { buildRedisConnectionOptions } from './redis/redis-connection.util.js';
import { UsersModule } from './users/users.module.js';
import { StreamersModule } from './streamers/streamers.module.js';
import { GiveawaysModule } from './giveaways/giveaways.module.js';
import { RulesEngineModule } from './rules-engine/rules-engine.module.js';
import { TwitchModule } from './twitch/twitch.module.js';
import { TwitchChatModule } from './twitch-chat/twitch-chat.module.js';
import { ParticipantsModule } from './participants/participants.module.js';
import { WinnersModule } from './winners/winners.module.js';
import { NotesModule } from './notes/notes.module.js';
import { DepositsModule } from './deposits/deposits.module.js';
import { AiAnalysisModule } from './ai-analysis/ai-analysis.module.js';
import { WebsocketModule } from './websocket/websocket.module.js';
import { PublicModule } from './public/public.module.js';
import { PublicGiveawayModule } from './public-giveaway/public-giveaway.module.js';
import { BotChatModule } from './bot-chat/bot-chat.module.js';
import { AdminModule } from './admin/admin.module.js';
import { MonitoringModule } from './monitoring/monitoring.module.js';
import { MetricsModule } from './metrics/metrics.module.js';
import { StreamerInvitesModule } from './streamer-invites/streamer-invites.module.js';
import { StreamerBlockedUsersModule } from './streamer-blocked-users/streamer-blocked-users.module.js';
import { ExtensionModule } from './extension/extension.module.js';
import { FairnessModule } from './fairness/fairness.module.js';
import configuration from './config/configuration.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      load: [configuration],
    }),
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 300,
      },
    ]),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      // standalone или Sentinel (HA) — общий билдер, чтобы Bull переключался при failover'е.
      useFactory: (config: ConfigService) => ({
        redis: buildRedisConnectionOptions(config),
      }),
      inject: [ConfigService],
    }),
    CryptoModule,
    PrismaModule,
    RedisModule,
    AuthModule,
    FairnessModule,
    UsersModule,
    StreamersModule,
    GiveawaysModule,
    RulesEngineModule,
    TwitchModule,
    TwitchChatModule,
    ParticipantsModule,
    WinnersModule,
    NotesModule,
    DepositsModule,
    AiAnalysisModule,
    WebsocketModule,
    PublicModule,
    PublicGiveawayModule,
    BotChatModule,
    StreamerInvitesModule,
    StreamerBlockedUsersModule,
    ExtensionModule,
    AdminModule,
    MonitoringModule,
    MetricsModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerSkipAuthGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
  ],
})
export class AppModule {}
