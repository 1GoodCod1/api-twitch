ALTER TABLE "GiveawayRule" RENAME COLUMN "cooldownDays" TO "cooldownHours";
UPDATE "GiveawayRule" SET "cooldownHours" = "cooldownHours" * 24 WHERE "cooldownHours" IS NOT NULL;
