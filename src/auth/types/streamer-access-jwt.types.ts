import type { Streamer, StreamerRole } from '@prisma/client';

export interface AssistantPermissions {
  manageGiveaways: boolean;
  manageDeposits: boolean;
  manageBot: boolean;
  manageBlocklist: boolean;
}

export const FULL_ASSISTANT_PERMISSIONS: AssistantPermissions = {
  manageGiveaways: true,
  manageDeposits: true,
  manageBot: true,
  manageBlocklist: true,
};

export interface SessionAssistantActor {
  isAssistant: true;
  twitchUserId: string;
  twitchUsername: string;
  displayName: string;
  twitchAvatar: string | null;
  permissions: AssistantPermissions;
}

export interface StreamerAssistantView {
  id: string;
  streamerId: string;
  twitchUserId: string;
  twitchUsername: string;
  displayName: string;
  twitchAvatar: string | null;
  permissions: AssistantPermissions;
  createdAt: string;
  updatedAt: string;
}

export interface AccessibleWorkspaceView {
  streamerId: string;
  twitchChannelId: string;
  twitchChannelName: string;
  twitchUsername: string;
  twitchAvatar: string | null;
  accessRole: 'OWNER' | 'ASSISTANT';
  permissions: AssistantPermissions;
}

export type StreamerWithSessionActor = Streamer & {
  __sessionActor?: SessionAssistantActor;
};

/** Claims streamer JWT (cookie `streamer_session`), кроме стандартных `iat` / `exp`. */
export interface StreamerAccessJwtPayload {
  sub: string;
  jti: string;
  twitchChannelId: string;
  username: string;
  role: StreamerRole;
  actorRole?: 'OWNER' | 'ASSISTANT';
  actorTwitchId?: string;
  actorUsername?: string;
  actorDisplayName?: string;
  actorAvatar?: string | null;
  iat?: number;
  exp?: number;
}
