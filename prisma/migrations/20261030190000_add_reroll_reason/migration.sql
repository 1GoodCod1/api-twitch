CREATE TYPE "RerollReason" AS ENUM ('COOLDOWN', 'TWINK', 'NO_RESPONSE', 'SUSPICIOUS');

ALTER TABLE "Winner" ADD COLUMN "rerollReason" "RerollReason";
