export interface TwitchProfile {
  id: string;
  login: string;
  display_name: string;
  email?: string;
  profile_image_url?: string;
}

export interface TwitchOAuthTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}
