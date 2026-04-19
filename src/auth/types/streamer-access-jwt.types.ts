import type { StreamerRole } from '@prisma/client';

/** Claims streamer JWT (cookie `streamer_session`), кроме стандартных `iat` / `exp`. */
export interface StreamerAccessJwtPayload {
  sub: string;
  jti: string;
  twitchChannelId: string;
  username: string;
  role: StreamerRole;
  iat?: number;
  exp?: number;
}
