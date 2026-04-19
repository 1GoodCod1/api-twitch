import { Controller, Get, Param, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { BruteForceGuard } from '../common/guards/brute-force.guard.js';
import { StreamerInvitesService } from './streamer-invites.service.js';

const TOKEN_REGEX = /^[a-f0-9]{64}$/;

@Controller('public/streamer-invites')
@Throttle({ default: { limit: 20, ttl: 60000 } })
export class StreamerInvitesPublicController {
  constructor(private invites: StreamerInvitesService) {}

  @Get(':token/status')
  @UseInterceptors(BruteForceGuard)
  async status(@Param('token') token: string) {
    if (!token || !TOKEN_REGEX.test(token)) {
      return { valid: false, reason: 'not_found' as const };
    }
    return this.invites.getStatus(token);
  }
}
