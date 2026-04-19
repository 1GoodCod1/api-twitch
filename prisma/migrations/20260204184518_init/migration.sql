-- CreateEnum
CREATE TYPE "StreamerRole" AS ENUM ('STREAMER', 'ADMIN');

-- CreateEnum
CREATE TYPE "GiveawayType" AS ENUM ('SUB', 'FOLLOW', 'CHAT', 'FM');

-- CreateEnum
CREATE TYPE "GiveawayStatus" AS ENUM ('PENDING', 'ACTIVE', 'ENDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WinnerStatus" AS ENUM ('WON', 'REROLLED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "AIRecommendation" AS ENUM ('OK', 'WARN', 'BLOCK');

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "twitchUsername" TEXT NOT NULL,
    "twitchAvatar" TEXT,
    "email" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Streamer" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "twitchChannelId" TEXT NOT NULL,
    "twitchChannelName" TEXT NOT NULL,
    "twitchUsername" TEXT NOT NULL,
    "twitchAvatar" TEXT,
    "email" TEXT,
    "accessToken" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "role" "StreamerRole" NOT NULL DEFAULT 'STREAMER',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Streamer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Giveaway" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "type" "GiveawayType" NOT NULL DEFAULT 'SUB',
    "title" TEXT NOT NULL,
    "description" TEXT,
    "duration" INTEGER NOT NULL,
    "status" "GiveawayStatus" NOT NULL DEFAULT 'PENDING',
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "winnerSelectedAt" TIMESTAMP(3),
    "settings" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Giveaway_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GiveawayRule" (
    "id" TEXT NOT NULL,
    "giveawayId" TEXT,
    "streamerId" TEXT NOT NULL,
    "followerDaysMin" INTEGER,
    "accountAgeDaysMin" INTEGER,
    "followWithinDays" INTEGER,
    "subOnly" BOOLEAN NOT NULL DEFAULT false,
    "excludeVip" BOOLEAN NOT NULL DEFAULT false,
    "excludeMod" BOOLEAN NOT NULL DEFAULT false,
    "messagesMin" INTEGER,
    "watchtimeMinMinutes" INTEGER,
    "customRules" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GiveawayRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Participant" (
    "id" TEXT NOT NULL,
    "giveawayId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "twitchUsername" TEXT NOT NULL,
    "entryMessage" TEXT,
    "entryTimestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "isEligible" BOOLEAN NOT NULL DEFAULT false,
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Participant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Winner" (
    "id" TEXT NOT NULL,
    "giveawayId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "twitchUsername" TEXT NOT NULL,
    "status" "WinnerStatus" NOT NULL DEFAULT 'WON',
    "wonAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cooldownUntil" TIMESTAMP(3),
    "rerolledAt" TIMESTAMP(3),
    "blockedAt" TIMESTAMP(3),
    "responseTimeout" TIMESTAMP(3),
    "winnerToken" TEXT,
    "responseMessage" TEXT,
    "respondedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Winner_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StreamerNote" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "winnerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StreamerNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatMessage" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "giveawayId" TEXT,
    "twitchUserId" TEXT NOT NULL,
    "twitchUsername" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "channelId" TEXT NOT NULL,

    CONSTRAINT "ChatMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AIAnalysis" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "winnerId" TEXT,
    "trustScore" INTEGER NOT NULL,
    "suspiciousFactors" JSONB NOT NULL,
    "recommendation" "AIRecommendation" NOT NULL,
    "analysisData" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AIAnalysis_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_twitchUserId_key" ON "User"("twitchUserId");

-- CreateIndex
CREATE INDEX "User_twitchUserId_idx" ON "User"("twitchUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Streamer_userId_key" ON "Streamer"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "Streamer_twitchChannelId_key" ON "Streamer"("twitchChannelId");

-- CreateIndex
CREATE INDEX "Streamer_twitchChannelId_idx" ON "Streamer"("twitchChannelId");

-- CreateIndex
CREATE INDEX "Streamer_twitchUsername_idx" ON "Streamer"("twitchUsername");

-- CreateIndex
CREATE INDEX "Giveaway_streamerId_status_idx" ON "Giveaway"("streamerId", "status");

-- CreateIndex
CREATE INDEX "Giveaway_status_idx" ON "Giveaway"("status");

-- CreateIndex
CREATE UNIQUE INDEX "GiveawayRule_giveawayId_key" ON "GiveawayRule"("giveawayId");

-- CreateIndex
CREATE INDEX "Participant_giveawayId_isEligible_idx" ON "Participant"("giveawayId", "isEligible");

-- CreateIndex
CREATE UNIQUE INDEX "Participant_giveawayId_userId_key" ON "Participant"("giveawayId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Participant_giveawayId_twitchUserId_key" ON "Participant"("giveawayId", "twitchUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Winner_winnerToken_key" ON "Winner"("winnerToken");

-- CreateIndex
CREATE INDEX "Winner_userId_idx" ON "Winner"("userId");

-- CreateIndex
CREATE INDEX "Winner_streamerId_idx" ON "Winner"("streamerId");

-- CreateIndex
CREATE INDEX "Winner_status_idx" ON "Winner"("status");

-- CreateIndex
CREATE INDEX "Winner_cooldownUntil_idx" ON "Winner"("cooldownUntil");

-- CreateIndex
CREATE INDEX "StreamerNote_streamerId_winnerId_idx" ON "StreamerNote"("streamerId", "winnerId");

-- CreateIndex
CREATE INDEX "ChatMessage_twitchUserId_timestamp_idx" ON "ChatMessage"("twitchUserId", "timestamp");

-- CreateIndex
CREATE INDEX "ChatMessage_giveawayId_timestamp_idx" ON "ChatMessage"("giveawayId", "timestamp");

-- CreateIndex
CREATE INDEX "ChatMessage_channelId_timestamp_idx" ON "ChatMessage"("channelId", "timestamp");

-- CreateIndex
CREATE UNIQUE INDEX "AIAnalysis_winnerId_key" ON "AIAnalysis"("winnerId");

-- CreateIndex
CREATE INDEX "AIAnalysis_userId_idx" ON "AIAnalysis"("userId");

-- CreateIndex
CREATE INDEX "AIAnalysis_recommendation_idx" ON "AIAnalysis"("recommendation");

-- AddForeignKey
ALTER TABLE "Streamer" ADD CONSTRAINT "Streamer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Giveaway" ADD CONSTRAINT "Giveaway_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GiveawayRule" ADD CONSTRAINT "GiveawayRule_giveawayId_fkey" FOREIGN KEY ("giveawayId") REFERENCES "Giveaway"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GiveawayRule" ADD CONSTRAINT "GiveawayRule_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Participant" ADD CONSTRAINT "Participant_giveawayId_fkey" FOREIGN KEY ("giveawayId") REFERENCES "Giveaway"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Participant" ADD CONSTRAINT "Participant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Winner" ADD CONSTRAINT "Winner_giveawayId_fkey" FOREIGN KEY ("giveawayId") REFERENCES "Giveaway"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Winner" ADD CONSTRAINT "Winner_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Winner" ADD CONSTRAINT "Winner_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StreamerNote" ADD CONSTRAINT "StreamerNote_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StreamerNote" ADD CONSTRAINT "StreamerNote_winnerId_fkey" FOREIGN KEY ("winnerId") REFERENCES "Winner"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StreamerNote" ADD CONSTRAINT "StreamerNote_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatMessage" ADD CONSTRAINT "ChatMessage_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AIAnalysis" ADD CONSTRAINT "AIAnalysis_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AIAnalysis" ADD CONSTRAINT "AIAnalysis_winnerId_fkey" FOREIGN KEY ("winnerId") REFERENCES "Winner"("id") ON DELETE SET NULL ON UPDATE CASCADE;
