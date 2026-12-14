/** Полезная нагрузка события `participant-joined` (Redis → WebSocket). */
export interface ParticipantJoinedPayload {
  userId: string;
  twitchUserId: string;
  twitchUsername: string;
  isEligible: boolean;
}

/** Фрагменты текста после разбора emotes / bits (Twitch IRC → @twurple/chat). */
export type ChatMessagePart =
  | { type: 'text'; text: string }
  | { type: 'emote'; id: string; name: string }
  | { type: 'cheer'; name: string; amount: number };

/** Сообщение чата, уходит в `chat-message` по сокету. */
export interface StreamerChatMessagePayload {
  userId: string;
  username: string;
  message: string;
  timestamp: Date;
  isParticipant?: boolean;
  eligible?: boolean;
  rejectionReason?: string;
  alreadyParticipated?: boolean;
  /** Не прошёл правила: причина по каждому розыгрышу */
  rejections?: Array<{ giveawayId: string; reason: string }>;
  giveawayId?: string;
  userColor?: string;
  badges?: Array<{ name: string; version: string }>;
  messageParts?: ChatMessagePart[];
}

/** Элемент выдачи поиска каналов Twitch (упрощённо под фронт). */
export interface TwitchChannelSearchHit {
  id: string;
  broadcaster_login: string;
  display_name: string;
  thumbnail_url: string | undefined;
  is_live: boolean;
  title: string;
  game_name: string | undefined;
}
