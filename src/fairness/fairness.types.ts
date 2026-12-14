import type { LuckPreview } from './luck-balance.service.js';

export type FairnessSourceType = 'STREAMER' | 'PUBLIC_DRAW' | 'SKIN_DROP';

export type FairnessRollOutcome = 'WON' | 'REROLLED' | 'BLOCKED' | 'REJECTED_BY_RULES';

export type ViewerParticipationOutcome =
  | 'WON'
  | 'REROLLED'
  | 'BLOCKED'
  | 'NOT_SELECTED'
  | 'PENDING_DRAW'
  | 'REJECTED_RULES'
  | 'CANCELLED';

export interface FairnessDrandProof {
  round: number;
  randomness: string;
  signature: string;
  chainHash: string;
}

/** Фиксация броска до выхода раунда drand + метка времени RFC 3161 на sha256(payload). */
export interface FairnessCommitProof {
  /** "giveawayId:participantsHash:rollIndex:drandRound" */
  payload: string;
  committedAt: string | null;
  /** Ответ TSA (DER, base64). null — служба меток не ответила. */
  stampToken: string | null;
  stampedAt: string | null;
  tsa: string | null;
}

/** Попытка броска, которая не завершилась (drand не ответил или подпись не сошлась). */
export interface FairnessFailedAttemptView {
  rollIndex: number;
  participantsCount: number;
  totalTickets: number;
  participantsHash: string;
  drandRound: number | null;
  reason: string | null;
  commit: FairnessCommitProof | null;
}

export interface FairnessRollPublicView {
  rollIndex: number;
  algorithm: string;
  participantsCount: number;
  totalTickets: number;
  participantsHash: string;
  payload: string;
  hmacHex: string;
  sliceHex: string;
  rollDecimal: string;
  winningTicket: number;
  winnerTwitchUserId: string;
  winnerUsername: string;
  winnerTicketFrom: number;
  winnerTicketTo: number;
  winnerWeight: number;
  outcome: FairnessRollOutcome;
  rejectionReason: string | null;
  drawnAt: string;
  /** Маяк случайности drand (V2). null для старых бросков V1. */
  drand: FairnessDrandProof | null;
  /** Фиксация до выхода раунда (V2). null для старых бросков. */
  commit: FairnessCommitProof | null;
  /** Подписанный бросок RANDOM.ORG (только для старых бросков V1). */
  randomOrg: {
    serialNumber: number;
    signature: string;
    random: Record<string, unknown>;
  } | null;
}

export interface FairnessWinnerView {
  twitchUserId: string;
  username: string;
  avatar: string | null;
  status: 'WON' | 'REROLLED' | 'BLOCKED';
  rerollReason: string | null;
  wonAt: string;
  winningTicket: number | null;
}

export interface FairnessProofSummary {
  algorithm: string;
  serverSeedHash: string;
  seedRevealed: boolean;
  serverSeed: string | null;
  seedRevealedAt: string | null;
  participantsHash: string | null;
  winnersCount: number;
  rolls: FairnessRollPublicView[];
  /** Незавершённые попытки бросков — показываются открыто, чтобы срыв броска нельзя было скрыть. */
  failedAttempts?: FairnessFailedAttemptView[];
  /** Баланс удачи (null — выключен или розыгрыш старый) */
  luckBalance?: FairnessLuckBalanceView | null;
}

export interface ViewerParticipationItem {
  giveawayId: string;
  source: FairnessSourceType;
  title: string;
  status: 'ACTIVE' | 'ENDED' | 'CANCELLED';
  startedAt: string;
  endedAt: string | null;
  entryMode: string;
  keywords: string[];
  channel: {
    channelId: string;
    login: string;
    displayName: string;
    avatar: string | null;
  };
  myEntry: {
    twitchUserId: string;
    username: string;
    entryTimestamp: string;
    entryMessage: string | null;
    entryWeight: number;
    isEligible: boolean;
    rejectionReason: string | null;
    ticketFrom: number | null;
    ticketTo: number | null;
    totalParticipants: number;
    totalTickets: number;
    winChancePercent: number;
    outcome: ViewerParticipationOutcome;
    rerollReason: string | null;
    /** Баланс удачи: сколько билетов и почему (null — баланс выключен) */
    luck?: LuckPreview | null;
  };
  winners: FairnessWinnerView[];
  fairness: FairnessProofSummary;
}

/** Разбор веса по балансу удачи: билеты = база × 100 × множитель / 1000 */
export interface FairnessEntryLuckView {
  baseWeight: number;
  factorPermille: number;
  scoreMilli: number;
}

export interface FairnessEntryPublicRow {
  twitchUserId: string;
  username: string;
  entryWeight: number;
  ticketFrom: number;
  ticketTo: number;
  entryTimestamp: string;
  isEligible: boolean;
  rejectionReason: string | null;
  luck?: FairnessEntryLuckView | null;
}

/** Параметры баланса удачи, зафиксированные в розыгрыше */
export interface FairnessLuckBalanceView {
  version: string;
  mode: string;
  windowHours: number;
  penaltyPermille: number;
  bonusPermille: number;
  minPermille: number;
  maxPermille: number;
  ticketUnit: number;
}

/** Полный разбор веса одного участника — для пересчёта в браузере */
export interface FairnessLuckBreakdown {
  giveawayId: string;
  twitchUserId: string;
  username: string;
  config: FairnessLuckBalanceView;
  baseWeight: number;
  factorPermille: number;
  scoreMilli: number;
  entryWeight: number;
  asOf: number;
  events: Array<{ g: string; t: number; c: number; w: 0 | 1; title: string | null }>;
}

export interface PublicFairnessCertificate {
  giveawayId: string;
  source: FairnessSourceType;
  title: string;
  status: 'ACTIVE' | 'ENDED' | 'CANCELLED';
  startedAt: string;
  endedAt: string | null;
  entryMode: string;
  keywords: string[];
  winnersCount: number;
  totalParticipants: number;
  totalTickets: number;
  channel: {
    channelId: string;
    login: string;
    displayName: string;
    avatar: string | null;
  };
  fairness: FairnessProofSummary;
  winners: FairnessWinnerView[];
  timestampedAt?: string | null;
  timestampToken?: string | null;
  viewerEntry: FairnessEntryPublicRow | null;
  entriesPreview: {
    items: FairnessEntryPublicRow[];
    total: number;
    limit: number;
    offset: number;
  };
}

export interface PublicFairnessPoolResponse {
  giveawayId: string;
  totalParticipants: number;
  totalTickets: number;
  participantsHash: string | null;
  truncated: boolean;
  entries: Array<{
    twitchUserId: string;
    username: string;
    entryWeight: number;
    ticketFrom: number;
    ticketTo: number;
  }>;
}
