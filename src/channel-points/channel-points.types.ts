/** Payload события channel.channel_points_custom_reward_redemption.add (v1) */
export interface ChannelPointsRedemptionEventV1 {
  id?: string;
  broadcaster_user_id?: string;
  user_id?: string;
  user_login?: string;
  user_name?: string;
  reward?: {
    id?: string;
    title?: string;
    cost?: number;
  };
  redeemed_at?: string;
  status?: string;
}

export function normalizeEntryMode(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function readRewardIdFromSettings(
  settings: Record<string, unknown> | null | undefined,
): string {
  if (!settings) return '';
  const v = settings.channelPointsRewardId;
  return typeof v === 'string' ? v.trim() : '';
}
