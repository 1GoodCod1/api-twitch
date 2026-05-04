export type ExtensionRole = 'broadcaster' | 'moderator' | 'viewer' | 'external';

export interface ExtensionJwtPayload {
  channel_id: string;
  opaque_user_id: string;
  user_id?: string;
  role: ExtensionRole;
  exp: number;
  iat?: number;
  pubsub_perms?: {
    listen?: string[];
    send?: string[];
  };
}
