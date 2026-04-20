export const GIVEAWAY_CACHE_TTL_MS = 60_000;
export const GIVEAWAY_CACHE_MAX_SIZE = 100;
export const USER_CACHE_TTL_SEC = 3600;
export const CHAT_MESSAGE_BATCH_INTERVAL_MS = 500;
export const CHAT_MESSAGE_BATCH_MAX = 500;

/** High watermark архивного буфера чата (см. TwitchChatService — дроп старых при перегрузке). */
export const CHAT_MESSAGE_BUFFER_HIGH_WATERMARK = 20_000;
