-- Баланс удачи (LUCK-BALANCE-V1): мягкая замена кулдауну
ALTER TABLE "FairnessSession" ADD COLUMN "luckBalance" JSONB;

ALTER TABLE "FairnessEntry" ADD COLUMN "baseWeight" INTEGER;
ALTER TABLE "FairnessEntry" ADD COLUMN "luckPermille" INTEGER;
ALTER TABLE "FairnessEntry" ADD COLUMN "luckScoreMilli" INTEGER;
ALTER TABLE "FairnessEntry" ADD COLUMN "luckInputs" JSONB;

-- Уже созданные раздачи остаются без баланса: их правила объявлены до появления режима
ALTER TABLE "SkinDrop" ADD COLUMN "luckMode" TEXT NOT NULL DEFAULT 'off';
ALTER TABLE "SkinDrop" ALTER COLUMN "luckMode" SET DEFAULT 'standard';

-- История по каналу: броски по времени
CREATE INDEX "FairnessRoll_drawnAt_idx" ON "FairnessRoll"("drawnAt");
