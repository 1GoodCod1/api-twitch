export type FairnessSourceType = 'STREAMER' | 'PUBLIC_DRAW';

export type FairnessRollOutcome = 'WON' | 'REROLLED' | 'BLOCKED' | 'REJECTED_BY_RULES';

export type ViewerParticipationOutcome =
  | 'WON'
  | 'REROLLED'
  | 'BLOCKED'
  | 'NOT_SELECTED'
  | 'PENDING_DRAW'
  | 'REJECTED_RULES'
  | 'CANCELLED';

export interface FairnessRollPublicView {
  rollIndex: number;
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
  };
  winners: FairnessWinnerView[];
  fairness: FairnessProofSummary;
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

