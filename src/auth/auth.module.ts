import { Module } from '@nestjs/common';
import { JwtModule, JwtModuleOptions } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { TwitchStreamerAuthService } from './twitch-streamer-auth.service.js';
import { StreamerJwtAuthService } from './streamer-jwt-auth.service.js';
import { StreamerProfileAuthService } from './streamer-profile-auth.service.js';
import { AuthSessionFlowService } from './auth-session-flow.service.js';
import { StreamerAssistantService } from './streamer-assistant.service.js';
import { StreamerAssistantController } from './streamer-assistant.controller.js';
import { TwitchStrategy } from './strategies/twitch.strategy.js';
import { JwtStrategy } from './strategies/jwt.strategy.js';
import { OAuthExceptionFilter } from './filters/oauth-exception.filter.js';
import { SessionService } from './services/session.service.js';
import { SessionValidationService } from './services/session-validation.service.js';
import { SessionGuard } from './guards/session.guard.js';
import { RefreshTokenGuard } from './guards/refresh-token.guard.js';
import { ViewerAuthService } from './viewer-auth.service.js';
import { TwitchViewerStrategy } from './strategies/twitch-viewer.strategy.js';
import { ViewerJwtAuthGuard } from './guards/viewer-jwt-auth.guard.js';
import { ViewerAuthController } from './viewer-auth.controller.js';
import { StreamersModule } from '../streamers/streamers.module.js';
import { TwitchModule } from '../twitch/twitch.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { UsersModule } from '../users/users.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';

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
          expiresIn: (configService.get<string>('JWT_EXPIRES_IN') ||
            '1d') as JwtModuleOptions['signOptions'] extends {
            expiresIn?: infer E;
          }
            ? E
            : never,
        },
        verifyOptions: { algorithms: ['HS256'] },
      }),
    }),
    StreamersModule,
    TwitchModule,
    RedisModule,
    UsersModule,
    CryptoModule,
  ],
  controllers: [AuthController, ViewerAuthController, StreamerAssistantController],
  providers: [
    StreamerAssistantService,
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
    RefreshTokenGuard,
    ViewerAuthService,
    TwitchViewerStrategy,
    ViewerJwtAuthGuard,
  ],
  exports: [
    AuthService,
    StreamerAssistantService,
    JwtModule,
    SessionService,
    SessionGuard,
    RefreshTokenGuard,
    ViewerAuthService,
    ViewerJwtAuthGuard,
  ],
})
export class AuthModule {}
