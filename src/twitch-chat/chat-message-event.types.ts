import type { ChatMessagePart } from '../websocket/websocket-events.types.js';

export interface ChatMessageEvent {
  userId: string;
  username: string;
  message: string;
  channelId: string;
  timestamp: Date;
  userColor?: string;
  badges?: Array<{ name: string; version: string }>;
  messageParts?: ChatMessagePart[];
}
