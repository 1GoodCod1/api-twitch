import { SetMetadata } from '@nestjs/common';
import type { AssistantPermissions } from '../types/streamer-access-jwt.types.js';

export const STREAMER_ASSISTANT_PERM_KEY = 'streamer_assistant_perm';

export type RequiredAssistantPermission = keyof AssistantPermissions | 'ownerOnly';

export const RequireAssistantPermission = (perm: RequiredAssistantPermission) =>
  SetMetadata(STREAMER_ASSISTANT_PERM_KEY, perm);
