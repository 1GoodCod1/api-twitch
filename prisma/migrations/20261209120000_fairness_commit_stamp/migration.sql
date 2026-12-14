-- Фиксация броска до выхода раунда drand: строка коммита и её метка времени RFC 3161
ALTER TABLE "FairnessRoll" ADD COLUMN IF NOT EXISTS "committedAt" TIMESTAMP(3);
ALTER TABLE "FairnessRoll" ADD COLUMN IF NOT EXISTS "commitPayload" TEXT;
ALTER TABLE "FairnessRoll" ADD COLUMN IF NOT EXISTS "commitStampToken" TEXT;
ALTER TABLE "FairnessRoll" ADD COLUMN IF NOT EXISTS "commitStampedAt" TIMESTAMP(3);
ALTER TABLE "FairnessRoll" ADD COLUMN IF NOT EXISTS "commitStampTsa" TEXT;
