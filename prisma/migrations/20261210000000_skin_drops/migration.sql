-- Профиль зрителя: трейд-ссылка Steam и дата создания Twitch-аккаунта
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "steamTradeUrl" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "steamTradeUrlAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "twitchCreatedAt" TIMESTAMP(3);

-- Раздачи скинов
CREATE TYPE "SkinDropStatus" AS ENUM ('OPEN', 'DRAWING', 'FINISHED', 'CANCELLED');
CREATE TYPE "SkinDropDelivery" AS ENUM ('STEAM_TRADE', 'SITE_LOGIN', 'TWITCH');

CREATE TABLE "SkinDrop" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "title" TEXT,
    "skinId" TEXT NOT NULL,
    "skinName" TEXT NOT NULL,
    "skinImage" TEXT NOT NULL,
    "rarityColor" TEXT NOT NULL,
    "exterior" TEXT,
    "statTrak" BOOLEAN NOT NULL DEFAULT false,
    "price" INTEGER,
    "copies" INTEGER NOT NULL DEFAULT 1,
    "drawnCount" INTEGER NOT NULL DEFAULT 0,
    "status" "SkinDropStatus" NOT NULL DEFAULT 'OPEN',
    "durationSec" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "autoDraw" BOOLEAN NOT NULL DEFAULT true,
    "delivery" "SkinDropDelivery" NOT NULL DEFAULT 'STEAM_TRADE',
    "deliverySite" TEXT,
    "minAccountAgeDays" INTEGER NOT NULL DEFAULT 0,
    "minWatchMinutes" INTEGER NOT NULL DEFAULT 0,
    "maxPerIp" INTEGER NOT NULL DEFAULT 3,
    "entriesCount" INTEGER NOT NULL DEFAULT 0,
    "drawnAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SkinDrop_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SkinDrop_slug_key" ON "SkinDrop"("slug");
CREATE INDEX "SkinDrop_streamerId_createdAt_idx" ON "SkinDrop"("streamerId", "createdAt");
CREATE INDEX "SkinDrop_status_endsAt_idx" ON "SkinDrop"("status", "endsAt");
ALTER TABLE "SkinDrop" ADD CONSTRAINT "SkinDrop_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "SkinDropEntry" (
    "dropId" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "avatar" TEXT,
    "deliveryValue" TEXT,
    "joinedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SkinDropEntry_pkey" PRIMARY KEY ("dropId", "twitchUserId")
);
CREATE INDEX "SkinDropEntry_dropId_joinedAt_idx" ON "SkinDropEntry"("dropId", "joinedAt");
CREATE INDEX "SkinDropEntry_twitchUserId_idx" ON "SkinDropEntry"("twitchUserId");
ALTER TABLE "SkinDropEntry" ADD CONSTRAINT "SkinDropEntry_dropId_fkey" FOREIGN KEY ("dropId") REFERENCES "SkinDrop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "SkinDropWinner" (
    "id" TEXT NOT NULL,
    "dropId" TEXT NOT NULL,
    "copyIndex" INTEGER NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "avatar" TEXT,
    "deliveryValue" TEXT,
    "rollIndex" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'WON',
    "drawnAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delivered" BOOLEAN NOT NULL DEFAULT false,
    "deliveredAt" TIMESTAMP(3),
    CONSTRAINT "SkinDropWinner_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SkinDropWinner_dropId_copyIndex_idx" ON "SkinDropWinner"("dropId", "copyIndex");
CREATE INDEX "SkinDropWinner_twitchUserId_idx" ON "SkinDropWinner"("twitchUserId");
ALTER TABLE "SkinDropWinner" ADD CONSTRAINT "SkinDropWinner_dropId_fkey" FOREIGN KEY ("dropId") REFERENCES "SkinDrop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Отдельный источник честности для раздач скинов
ALTER TYPE "FairnessSource" ADD VALUE IF NOT EXISTS 'SKIN_DROP';
