import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { JwtModule, JwtModuleOptions } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { TwitchStreamerAuthService } from './twitch-streamer-auth.service.js';
import { StreamerJwtAuthService } from './streamer-jwt-auth.service.js';
import { StreamerProfileAuthService } from './streamer-profile-auth.service.js';
import { AuthSessionFlowService } from './auth-session-flow.service.js';
import { TwitchStrategy } from './strategies/twitch.strategy.js';
import { JwtStrategy } from './strategies/jwt.strategy.js';
import { OAuthExceptionFilter } from './filters/oauth-exception.filter.js';
import { SessionService } from './services/session.service.js';
import { SessionValidationService } from './services/session-validation.service.js';
import { SessionGuard } from './guards/session.guard.js';
import { CaptureInviteMiddleware } from './middleware/capture-invite.middleware.js';
import { StreamersModule } from '../streamers/streamers.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { RedisModule } from '../redis/redis.module.js';

@Module({
  imports: [
    PassportModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService): JwtModuleOptions => ({
        secret: configService.getOrThrow<string>('JWT_SECRET'),
        signOptions: {
          algorithm: 'HS256',
          expiresIn: (configService.get<string>('JWT_EXPIRES_IN') || '1d') as JwtModuleOptions['signOptions'] extends { expiresIn?: infer E } ? E : never,
        },
        verifyOptions: { algorithms: ['HS256'] },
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
