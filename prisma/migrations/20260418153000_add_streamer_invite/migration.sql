-- CreateTable
CREATE TABLE "StreamerInvite" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "usedByStreamerId" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StreamerInvite_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StreamerInvite_token_key" ON "StreamerInvite"("token");

-- CreateIndex
CREATE INDEX "StreamerInvite_expiresAt_idx" ON "StreamerInvite"("expiresAt");

-- CreateIndex
CREATE INDEX "StreamerInvite_usedAt_idx" ON "StreamerInvite"("usedAt");

-- AddForeignKey
ALTER TABLE "StreamerInvite" ADD CONSTRAINT "StreamerInvite_usedByStreamerId_fkey" FOREIGN KEY ("usedByStreamerId") REFERENCES "Streamer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
