-- AlterTable: add OAuth token fields to User for viewer login support
ALTER TABLE "User"
  ADD COLUMN "accessToken"    TEXT,
  ADD COLUMN "refreshToken"   TEXT,
  ADD COLUMN "tokenExpiresAt" TIMESTAMP(3),
  ADD COLUMN "scopes"         TEXT;
