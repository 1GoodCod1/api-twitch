-- Галка «только кто ни разу не выигрывал на этом канале»
ALTER TABLE "GiveawayRule" ADD COLUMN "neverWonOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SkinDrop" ADD COLUMN "neverWonOnly" BOOLEAN NOT NULL DEFAULT false;
