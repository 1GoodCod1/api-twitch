import type { ExtensionRole } from './extension-payload.dto.js';

export interface ActiveGiveawayPanelWinnerDto {
  /** DB id строки Winner — для заметок стримера */
  winnerId?: string;
  twitchUserId: string;
  twitchUsername: string;
  profileImageUrl: string | null;
  accountAgeDays: number | null;
  followerDays: number | null;
  isSubscriber: boolean | null;
  /** Момент победы (для таймера «с 00:00» в live panel) */
  wonAt?: string | null;
  responseTimeout?: string | null;
  respondedAt?: string | null;
  responseMessage?: string | null;
}

export interface ActiveGiveawayDto {
  id: string;
  title: string;
  participantsCount: number;
  durationSeconds: number;
  startedAt: string;
  endsAt: string;
  status: 'ACTIVE' | 'ENDED';
  winnersCount: number;
  /** Все текущие WON по розыгрышу (слоты 1..N) */
  currentWinners?: ActiveGiveawayPanelWinnerDto[];
  /** @deprecated первый из currentWinners */
  currentWinner?: ActiveGiveawayPanelWinnerDto | null;
}

export interface ViewerGiveawayState {
  status: 'idle' | 'active' | 'ended';
  giveaway: ActiveGiveawayDto | null;
  isParticipating: boolean;
  winner: { userId: string; displayName: string } | null;
  /** Все победители текущего результата (мульти-слоты) */
  winners?: { userId: string; displayName: string }[];
  isWinner: boolean;
  joinCommand: string;
  /** Как зрители могут войти — для копий в viewer UI */
  entryMode: 'keyword' | 'any_message';
  /** Момент победы (ISO) — тот же таймер «с нуля», что в live panel */
  wonAt?: string | null;
  /** Для победителя: крайний срок подтверждения (ISO) */
  responseDeadline?: string | null;
  /** Победитель уже нажал Confirm в панели */
  hasClaimed?: boolean;
  /**
   * Пользователь был в победителях этого розыгрыша, но слот сняли рероллом (статус Winner REROLLED).
   * Отличает от обычного «не выиграл».
   */
  wasRerolledFromGiveaway?: boolean;
  /** Роль из JWT; для вьюера панели — подсказки стримеру vs зрителю */
  extensionRole?: ExtensionRole;
}
