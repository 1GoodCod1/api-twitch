-- Несколько дел (сайтов) на одного победителя
DROP INDEX IF EXISTS "DepositCase_winnerId_key";
CREATE INDEX IF NOT EXISTS "DepositCase_winnerId_idx" ON "DepositCase"("winnerId");
