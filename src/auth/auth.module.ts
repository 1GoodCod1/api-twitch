import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { JwtModule, JwtModuleOptions } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { TwitchStreamerAuthService } from './twitch-streamer-auth.service';
import { StreamerJwtAuthService } from './streamer-jwt-auth.service';
import { StreamerProfileAuthService } from './streamer-profile-auth.service';
import { AuthSessionFlowService } from './auth-session-flow.service';
import { TwitchStrategy } from './strategies/twitch.strategy';
import { JwtStrategy } from './strategies/jwt.strategy';
import { OAuthExceptionFilter } from './filters/oauth-exception.filter';
import { SessionService } from './services/session.service';
import { SessionValidationService } from './services/session-validation.service';
import { SessionGuard } from './guards/session.guard';
import { CaptureInviteMiddleware } from './middleware/capture-invite.middleware';
import { StreamersModule } from '../streamers/streamers.module';
import { TwitchModule } from '../twitch/twitch.module';
import { RedisModule } from '../redis/redis.module';

@Module({
  imports: [
    PassportModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService): JwtModuleOptions => ({
        secret: configService.getOrThrow<string>('JWT_SECRET'),
        signOptions: {
          expiresIn: (configService.get<string>('JWT_EXPIRES_IN') || '7d') as JwtModuleOptions['signOptions'] extends { expiresIn?: infer E } ? E : never,
        },
      }),
    }),
    StreamersModule,
    TwitchModule,
    RedisModule,
  ],
  controllers: [AuthController],
  providers: [
    TwitchStreamerAuthService,
    StreamerJwtAuthService,
    StreamerProfileAuthService,
    AuthSessionFlowService,
    AuthService,
    TwitchStrategy,
    JwtStrategy,
    OAuthExceptionFilter,
    SessionService,
    SessionValidationService,
    SessionGuard,
  ],
  exports: [AuthService, JwtModule, SessionService, SessionGuard],
})
export class AuthModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(CaptureInviteMiddleware)
      .forRoutes({ path: 'auth/twitch', method: RequestMethod.GET });
  }
}
