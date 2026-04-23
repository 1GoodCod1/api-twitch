/** Литеральные имена каналов и событий Redis для розыгрышей (единая точка правды). */
export const GIVEAWAY_REDIS_CHANNELS = {
  wildcard: 'giveaway:*',
  events: 'giveaway:events',
} as const;

export type GiveawayRedisPayloadEvent =
  | 'giveaway-started'
  | 'giveaway-ended'
  | 'winner-selected'
  | 'participant-joined'
  | 'participant-count'
  | 'chat-message-update'
  | 'winner-responded';
