-- CreateTable: bot chat-reader credentials (single row) for EventSub channel.chat.message
CREATE TABLE "BotCredential" (
    "id"             TEXT NOT NULL,
    "twitchUserId"   TEXT NOT NULL,
    "twitchUsername" TEXT NOT NULL,
    "accessToken"    TEXT NOT NULL,
    "refreshToken"   TEXT NOT NULL,
    "scopes"         TEXT,
    "expiresIn"      INTEGER,
    "obtainedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"      TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotCredential_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BotCredential_twitchUserId_key" ON "BotCredential"("twitchUserId");
