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
  giveawayId?: string;
  /** Цвет ника из IRC (hex), если пользователь задал в Twitch. */
  userColor?: string;
  /** Пары badge/version из тега badges (moderator/1, subscriber/3000, …). */
  badges?: Array<{ name: string; version: string }>;
  /** Разобранное тело сообщения (эмодзи, bits); если нет — клиент показывает `message` как текст. */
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
