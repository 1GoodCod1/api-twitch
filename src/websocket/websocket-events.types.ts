/** Полезная нагрузка события `participant-joined` (Redis → WebSocket). */
export interface ParticipantJoinedPayload {
  userId: string;
  twitchUserId: string;
  twitchUsername: string;
  isEligible: boolean;
}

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
