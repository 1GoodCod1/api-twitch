declare module 'passport-oauth2' {
  export class InternalOAuthError extends Error {
    oauthError?: { statusCode?: number; data?: string };
    constructor(message?: string, err?: unknown);
  }
}
