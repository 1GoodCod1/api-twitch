CREATE TABLE "StreamerAssistant" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "twitchUsername" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "twitchAvatar" TEXT,
    "manageGiveaways" BOOLEAN NOT NULL DEFAULT true,
    "manageDeposits" BOOLEAN NOT NULL DEFAULT true,
    "manageBot" BOOLEAN NOT NULL DEFAULT true,
    "manageBlocklist" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StreamerAssistant_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StreamerAssistant_streamerId_key" ON "StreamerAssistant"("streamerId");
CREATE INDEX "StreamerAssistant_twitchUserId_idx" ON "StreamerAssistant"("twitchUserId");
CREATE INDEX "StreamerAssistant_twitchUsername_idx" ON "StreamerAssistant"("twitchUsername");

ALTER TABLE "StreamerAssistant" ADD CONSTRAINT "StreamerAssistant_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
