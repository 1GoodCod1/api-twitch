/** Twitch GET users → broadcaster_type */
export type TwitchBroadcasterType = '' | 'affiliate' | 'partner';

export interface TwitchProfile {
  id: string;
  login: string;
  display_name: string;
  email?: string;
  profile_image_url?: string;
  /** Пустое — аккаунт без статуса вещателя (обычный зритель). */
  broadcaster_type?: TwitchBroadcasterType;
}

export interface TwitchOAuthTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  /** Пробел-разделённая строка scope из ответа Twitch OAuth (если есть). */
  scope?: string;
}
