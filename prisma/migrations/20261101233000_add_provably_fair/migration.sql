DO $$ BEGIN
    CREATE TYPE "FairnessSource" AS ENUM ('STREAMER', 'PUBLIC_DRAW');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "FairnessSession" (
    "giveawayId" TEXT NOT NULL,
    "source" "FairnessSource" NOT NULL DEFAULT 'STREAMER',
    "channelId" TEXT NOT NULL,
    "channelLogin" TEXT NOT NULL,
    "channelDisplayName" TEXT NOT NULL,
    "channelAvatar" TEXT,
    "title" TEXT NOT NULL,
    "entryMode" TEXT NOT NULL DEFAULT 'keyword',
    "keywords" JSONB NOT NULL DEFAULT '[]',
    "winnersCount" INTEGER NOT NULL DEFAULT 1,
    "serverSeed" TEXT NOT NULL,
    "serverSeedHash" TEXT NOT NULL,
    "seedRevealed" BOOLEAN NOT NULL DEFAULT false,
    "seedRevealedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "totalParticipants" INTEGER NOT NULL DEFAULT 0,
    "totalTickets" INTEGER NOT NULL DEFAULT 0,
    "participantsHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FairnessSession_pkey" PRIMARY KEY ("giveawayId")
);

CREATE TABLE IF NOT EXISTS "FairnessRoll" (
    "id" TEXT NOT NULL,
    "giveawayId" TEXT NOT NULL,
    "rollIndex" INTEGER NOT NULL,
    "winnerId" TEXT,
    "participantsCount" INTEGER NOT NULL,
    "totalTickets" INTEGER NOT NULL,
    "participantsHash" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "hmacHex" TEXT NOT NULL,
    "sliceHex" TEXT NOT NULL,
    "rollDecimal" TEXT NOT NULL,
    "winningTicket" INTEGER NOT NULL,
    "winnerTwitchUserId" TEXT NOT NULL,
    "winnerUsername" TEXT NOT NULL,
    "winnerTicketFrom" INTEGER NOT NULL,
    "winnerTicketTo" INTEGER NOT NULL,
    "winnerWeight" INTEGER NOT NULL DEFAULT 1,
    "outcome" TEXT NOT NULL DEFAULT 'WON',
    "rejectionReason" TEXT,
    "drawnAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FairnessRoll_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "FairnessEntry" (
    "giveawayId" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "twitchUsername" TEXT NOT NULL,
    "entryWeight" INTEGER NOT NULL DEFAULT 1,
    "ticketFrom" INTEGER NOT NULL,
    "ticketTo" INTEGER NOT NULL,
    "entryMessage" TEXT,
    "entryTimestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "isEligible" BOOLEAN NOT NULL DEFAULT true,
    "rejectionReason" TEXT,

    CONSTRAINT "FairnessEntry_pkey" PRIMARY KEY ("giveawayId","twitchUserId")
);

CREATE INDEX IF NOT EXISTS "FairnessSession_channelId_idx" ON "FairnessSession"("channelId");
CREATE INDEX IF NOT EXISTS "FairnessSession_channelLogin_idx" ON "FairnessSession"("channelLogin");
CREATE INDEX IF NOT EXISTS "FairnessSession_status_createdAt_idx" ON "FairnessSession"("status", "createdAt");

CREATE UNIQUE INDEX IF NOT EXISTS "FairnessRoll_giveawayId_rollIndex_key" ON "FairnessRoll"("giveawayId", "rollIndex");
CREATE INDEX IF NOT EXISTS "FairnessRoll_giveawayId_idx" ON "FairnessRoll"("giveawayId");
CREATE INDEX IF NOT EXISTS "FairnessRoll_winnerId_idx" ON "FairnessRoll"("winnerId");
CREATE INDEX IF NOT EXISTS "FairnessRoll_winnerTwitchUserId_idx" ON "FairnessRoll"("winnerTwitchUserId");

CREATE INDEX IF NOT EXISTS "FairnessEntry_twitchUserId_entryTimestamp_idx" ON "FairnessEntry"("twitchUserId", "entryTimestamp");
CREATE INDEX IF NOT EXISTS "FairnessEntry_giveawayId_ticketFrom_idx" ON "FairnessEntry"("giveawayId", "ticketFrom");

DO $$ BEGIN
    ALTER TABLE "FairnessRoll" ADD CONSTRAINT "FairnessRoll_giveawayId_fkey" FOREIGN KEY ("giveawayId") REFERENCES "FairnessSession"("giveawayId") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    ALTER TABLE "FairnessEntry" ADD CONSTRAINT "FairnessEntry_giveawayId_fkey" FOREIGN KEY ("giveawayId") REFERENCES "FairnessSession"("giveawayId") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

