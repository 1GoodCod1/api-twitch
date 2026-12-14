import { Body, Controller, Delete, Get, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { StreamerGuard } from './guards/streamer.guard.js';
import { CurrentUser } from './decorators/current-user.decorator.js';
import { RequireAssistantPermission } from './decorators/require-assistant-permission.decorator.js';
import { StreamerAssistantService } from './streamer-assistant.service.js';
import type {
  AssistantPermissions,
  StreamerWithSessionActor,
} from './types/streamer-access-jwt.types.js';

@Controller('streamer-assistant')
@UseGuards(JwtAuthGuard, StreamerGuard)
export class StreamerAssistantController {
  constructor(private readonly assistantService: StreamerAssistantService) {}

  @Get()
  async getCurrent(@CurrentUser() streamer: StreamerWithSessionActor) {
    const assistant = await this.assistantService.getForStreamer(streamer.id);
    return { assistant };
  }

  @Get('lookup')
  @RequireAssistantPermission('ownerOnly')
  async lookup(@CurrentUser() streamer: StreamerWithSessionActor, @Query('nick') nick: string) {
    return this.assistantService.lookupTwitchCandidate(streamer, nick);
  }

  @Post()
  @RequireAssistantPermission('ownerOnly')
  async bind(
    @CurrentUser() streamer: StreamerWithSessionActor,
    @Body()
    body: {
      twitchUsername: string;
      permissions?: Partial<AssistantPermissions>;
    },
  ) {
    const assistant = await this.assistantService.bindAssistant(streamer, body);
    return { assistant };
  }

  @Patch()
  @RequireAssistantPermission('ownerOnly')
  async updatePermissions(
    @CurrentUser() streamer: StreamerWithSessionActor,
    @Body() body: { permissions?: Partial<AssistantPermissions> } & Partial<AssistantPermissions>,
  ) {
    const patch = body.permissions ?? body;
    const assistant = await this.assistantService.updatePermissions(streamer, patch);
    return { assistant };
  }

  @Delete()
  @RequireAssistantPermission('ownerOnly')
  async unbind(@CurrentUser() streamer: StreamerWithSessionActor) {
    await this.assistantService.unbindAssistant(streamer);
    return { ok: true };
  }
}
