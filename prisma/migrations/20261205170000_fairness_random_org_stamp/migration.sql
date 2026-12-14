ALTER TABLE "FairnessRoll" ADD COLUMN IF NOT EXISTS "randomOrgProof" TEXT;
ALTER TABLE "FairnessSession" ADD COLUMN IF NOT EXISTS "timestampToken" TEXT;
ALTER TABLE "FairnessSession" ADD COLUMN IF NOT EXISTS "timestampedAt" TIMESTAMP(3);
