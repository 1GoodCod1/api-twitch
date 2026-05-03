import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { TwitchService } from './twitch.service.js';
import { TwitchGraphqlService } from './twitch-graphql.service.js';

@Module({
  imports: [
    HttpModule.register({
      timeout: 5000,
      maxRedirects: 5,
    }),
    ConfigModule,
  ],
  providers: [TwitchService, TwitchGraphqlService],
  exports: [TwitchService, TwitchGraphqlService],
})
export class TwitchModule {}
