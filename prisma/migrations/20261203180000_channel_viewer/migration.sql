CREATE TABLE "ChannelViewer" (
    "streamerId" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "watchtimeMinutes" INTEGER NOT NULL DEFAULT 0,
    "currentStreak" INTEGER NOT NULL DEFAULT 0,
    "bestStreak" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChannelViewer_pkey" PRIMARY KEY ("streamerId","twitchUserId")
);

CREATE INDEX "ChannelViewer_streamerId_watchtimeMinutes_idx" ON "ChannelViewer"("streamerId", "watchtimeMinutes");

ALTER TABLE "ChannelViewer" ADD CONSTRAINT "ChannelViewer_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
