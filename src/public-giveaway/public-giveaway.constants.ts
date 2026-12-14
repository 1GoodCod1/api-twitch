export const PUBG_REDIS_CHANNELS = {
  events: 'pubg:events',
  ws: 'pubg:ws',
} as const;

export const PUBG_KEYS = {
  meta: (id: string) => `pubg:meta:${id}`,
  ids: (id: string) => `pubg:ids:${id}`,
  names: (id: string) => `pubg:names:${id}`,
  joined: (id: string) => `pubg:joined:${id}`,
  login: (login: string) => `pubg:login:${login}`,
  active: 'pubg:active',
  channels: 'pubg:channels',
  draw: (id: string) => `pubg:draw:${id}`,
  awaiting: 'pubg:awaiting',
  stats: (id: string) => `pubg:stats:${id}`,
  goWorkerAlive: 'pubg:goworker:alive',
} as const;

export const PUBG_MEMBER_SEP = '\t';
export const PUBG_TTL_SEC = 6 * 60 * 60; // 6 часов
export const PUBG_MAX_DURATION_SEC = 6 * 60 * 60;
export const PUBG_MAX_WINNERS = 2;
export const PUBG_MAX_ACTIVE_PER_CHANNEL = 2;
export const PUBG_NAMES_SNAPSHOT_CAP = 200;

export type PublicGiveawayStatus = 'active' | 'ended';

export interface PublicGiveawayMeta {
  id: string;
  channelId: string;
  channelLogin: string;
  keywords: string[];
  anyMessage: boolean;
  winnersCount: number;
  status: PublicGiveawayStatus;
  createdAt: number;
  endsAt?: number;
  ownerToken: string;
  serverSeed?: string;
  serverSeedHash?: string;
}

export interface PublicGiveawayView {
  id: string;
  channelId: string;
  channelLogin: string;
  keywords: string[];
  anyMessage: boolean;
  winnersCount: number;
  status: PublicGiveawayStatus;
  createdAt: number;
  endsAt?: number;
  serverSeedHash?: string;
  count: number;
  stats?: {
    messages: number;
    duplicates: number;
  };
}

export interface PublicGiveawayWinner {
  twitchUserId: string;
  username: string;
}

export interface PublicGiveawayFairnessRollBrief {
  rollIndex: number;
  winningTicket: number;
  totalTickets: number;
  winnerUsername: string;
}

/** Состояние последнего draw: победители и ответ в чате Twitch. */
export interface PublicGiveawayDrawState {
  winners: PublicGiveawayWinner[];
  wonAt: number;
  responseMessage: string | null;
  respondedAt: number | null;
  /** Ответ каждого победителя отдельно: ключ — twitchUserId (или ник в нижнем регистре) */
  responses?: Record<string, { message: string; respondedAt: number }>;
  stats?: {
    messages: number;
    duplicates: number;
  };
  fairness?: {
    giveawayId: string;
    serverSeedHash: string;
    serverSeed: string | null;
    rolls: PublicGiveawayFairnessRollBrief[];
  };
}

/** Макс. длина накопленного ответа победителя в чате. */
export const PUBG_MAX_RESPONSE_LEN = 10_000;

/** Лёгкая мета для runtime/процессора (без секретов). */
export interface PublicGiveawayRuntimeMeta {
  id: string;
  channelId: string;
  channelLogin: string;
  keywords: string[];
  anyMessage: boolean;
  winnersCount: number;
}

/** Сколько ников участников отдать владельцу для анимации отбора (Plinko). */
export const PUBG_DRAW_SAMPLE = 60;
