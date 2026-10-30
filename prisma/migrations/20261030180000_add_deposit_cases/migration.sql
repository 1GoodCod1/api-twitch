CREATE TYPE "DepositCurrency" AS ENUM ('RUB', 'USD');

CREATE TABLE "DepositCase" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "winnerId" TEXT,
    "nick" TEXT NOT NULL,
    "site" TEXT NOT NULL DEFAULT '',
    "currency" "DepositCurrency" NOT NULL DEFAULT 'RUB',
    "deposit" DECIMAL(14,2) NOT NULL,
    "topups" JSONB NOT NULL DEFAULT '[]',
    "withdrawals" JSONB NOT NULL DEFAULT '[]',
    "note" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DepositCase_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DepositCase_winnerId_key" ON "DepositCase"("winnerId");
CREATE INDEX "DepositCase_streamerId_createdAt_idx" ON "DepositCase"("streamerId", "createdAt");

ALTER TABLE "DepositCase" ADD CONSTRAINT "DepositCase_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DepositCase" ADD CONSTRAINT "DepositCase_winnerId_fkey" FOREIGN KEY ("winnerId") REFERENCES "Winner"("id") ON DELETE SET NULL ON UPDATE CASCADE;
