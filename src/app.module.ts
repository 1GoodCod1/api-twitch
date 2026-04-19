import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { BullModule } from '@nestjs/bull';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './auth/auth.module';
import { ThrottlerSkipAuthGuard } from './auth/guards/throttler-skip-auth.guard';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { CryptoModule } from './common/crypto/crypto.module';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { UsersModule } from './users/users.module';
import { StreamersModule } from './streamers/streamers.module';
import { GiveawaysModule } from './giveaways/giveaways.module';
import { RulesEngineModule } from './rules-engine/rules-engine.module';
import { TwitchModule } from './twitch/twitch.module';
import { TwitchChatModule } from './twitch-chat/twitch-chat.module';
import { ParticipantsModule } from './participants/participants.module';
import { WinnersModule } from './winners/winners.module';
import { NotesModule } from './notes/notes.module';
import { AiAnalysisModule } from './ai-analysis/ai-analysis.module';
import { WebsocketModule } from './websocket/websocket.module';
import { PublicModule } from './public/public.module';
import { AdminModule } from './admin/admin.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { StreamerInvitesModule } from './streamer-invites/streamer-invites.module';
import configuration from './config/configuration';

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
        limit: 300, // dashboard polls giveaways + winners; 100 was too low
      },
    ]),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        redis: {
          host: config.get<string>('REDIS_HOST') || 'localhost',
          port: config.get<number>('REDIS_PORT') || 6379,
          password: config.get<string>('REDIS_PASSWORD') || undefined,
        },
      }),
      inject: [ConfigService],
    }),
    CryptoModule,
    PrismaModule,
    RedisModule,
    AuthModule,
    UsersModule,
    StreamersModule,
    GiveawaysModule,
    RulesEngineModule,
    TwitchModule,
    TwitchChatModule,
    ParticipantsModule,
    WinnersModule,
    NotesModule,
    AiAnalysisModule,
    WebsocketModule,
    PublicModule,
    StreamerInvitesModule,
    AdminModule,
    MonitoringModule,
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
