-- Глобальный блок-лист стримера. Композитный PK (streamerId, twitchUserId) →
-- O(1) проверка наличия + защита от дублей при race-условии.
CREATE TABLE "StreamerBlockedUser" (
  "streamerId"     TEXT      NOT NULL,
  "twitchUserId"   TEXT      NOT NULL,
  "twitchUsername" TEXT      NOT NULL,
  "reason"         TEXT,
  "blockedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "StreamerBlockedUser_pkey" PRIMARY KEY ("streamerId", "twitchUserId"),
  CONSTRAINT "StreamerBlockedUser_streamerId_fkey"
    FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE
);

CREATE INDEX "StreamerBlockedUser_streamerId_idx"
  ON "StreamerBlockedUser" ("streamerId");

CREATE INDEX "StreamerBlockedUser_twitchUserId_idx"
  ON "StreamerBlockedUser" ("twitchUserId");
