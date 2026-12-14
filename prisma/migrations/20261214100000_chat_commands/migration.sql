-- Свои команды стримера в чате (отвечает бот сайта)
CREATE TABLE "ChatCommand" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "response" TEXT NOT NULL,
    "access" TEXT NOT NULL DEFAULT 'everyone',
    "cooldownSec" INTEGER NOT NULL DEFAULT 10,
    "userCooldownSec" INTEGER NOT NULL DEFAULT 0,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "uses" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChatCommand_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ChatCommand_streamerId_name_key" ON "ChatCommand"("streamerId", "name");

ALTER TABLE "ChatCommand" ADD CONSTRAINT "ChatCommand_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
