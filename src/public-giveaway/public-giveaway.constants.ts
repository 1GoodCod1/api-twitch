/**
 * Константы публичных (эфемерных) розыгрышей.
 * Всё живёт только в Redis под TTL — без Postgres и без привязки к Streamer.
 */

/** Redis pub/sub каналы. */
export const PUBG_REDIS_CHANNELS = {
  /** Жизненный цикл: pubg-started / pubg-ended. Слушают runtime (процессор) и IRC (join/part). */
  events: 'pubg:events',
  /** Realtime для WS-gateway: participant-joined / participant-count / pubg-winner / pubg-ended. */
  ws: 'pubg:ws',
} as const;

/** Построители Redis-ключей. */
export const PUBG_KEYS = {
  /** JSON-мета розыгрыша (вкл. ownerToken). */
  meta: (id: string) => `pubg:meta:${id}`,
  /** Bitmap дедупликации участников. */
  bitmap: (id: string) => `pubg:bitmap:${id}`,
  /** SET ников участников: члены `"{twitchUserId}\t{username}"`. */
  names: (id: string) => `pubg:names:${id}`,
  /** SET id активных розыгрышей канала-логина — для расчёта «есть ли ещё активные» при part. */
  login: (login: string) => `pubg:login:${login}`,
  /** Глобальный индекс активных id — для перезагрузки runtime после рестарта. */
  active: 'pubg:active',
  /** SET `"{login}\t{channelId}"` активных каналов — для rejoin IRC после реконнекта. */
  channels: 'pubg:channels',
  /** JSON состояния последнего розыгрыша (победители + ответ в чате). */
  draw: (id: string) => `pubg:draw:${id}`,
  /** Глобальный индекс розыгрышей с ожиданием ответа победителя. */
  awaiting: 'pubg:awaiting',
} as const;

/** Разделитель внутри членов SET `pubg:names` и `pubg:channels`. */
export const PUBG_MEMBER_SEP = '\t';

/** TTL ключей розыгрыша (ключи живут дольше таймера, чтобы можно было разыграть после окончания набора). */
export const PUBG_TTL_SEC = 6 * 60 * 60; // 6 часов
/** Максимальная длительность авто-стопа набора участников. */
export const PUBG_MAX_DURATION_SEC = 6 * 60 * 60;
/** Максимум победителей за один розыгрыш. */
export const PUBG_MAX_WINNERS = 2;
/** Максимум одновременных активных отборов на один канал (двойной режим = 2). */
export const PUBG_MAX_ACTIVE_PER_CHANNEL = 2;
/** Сколько ников отдаём в снапшоте при подключении к комнате (UI-кап, в Redis хранятся все). */
export const PUBG_NAMES_SNAPSHOT_CAP = 500;

export type PublicGiveawayStatus = 'active' | 'ended';

/** Полная мета (хранится в Redis, ownerToken наружу не отдаём). */
export interface PublicGiveawayMeta {
  id: string;
  channelId: string;
  channelLogin: string;
  keywords: string[];
  /** true — участвует любой написавший сообщение (ключевое слово не нужно). */
  anyMessage: boolean;
  winnersCount: number;
  status: PublicGiveawayStatus;
  createdAt: number;
  endsAt?: number;
  ownerToken: string;
}

/** Публичное представление (без ownerToken, со счётчиком). */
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
  count: number;
}

export interface PublicGiveawayWinner {
  twitchUserId: string;
  username: string;
}

/** Состояние последнего draw: победители и ответ в чате Twitch. */
export interface PublicGiveawayDrawState {
  winners: PublicGiveawayWinner[];
  wonAt: number;
  responseMessage: string | null;
  respondedAt: number | null;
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
