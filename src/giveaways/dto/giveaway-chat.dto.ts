export interface GiveawayChatMessage {
  userId: string;
  username: string;
  message: string;
  timestamp: Date;
  isParticipant?: boolean;
  eligible?: boolean;
  rejectionReason?: string;
  alreadyParticipated?: boolean;
}
