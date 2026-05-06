-- AlterTable: add pendingEligibility flag for optimistic registration flow.
-- Default false → existing rows are unaffected (treated as "already evaluated"),
-- so the migration is a pure additive change with no behavioral risk on apply.
ALTER TABLE "Participant"
  ADD COLUMN "pendingEligibility" BOOLEAN NOT NULL DEFAULT false;

-- Partial index: only the small set of currently-pending rows is indexed, so the
-- index stays tiny even on tables with millions of historical participants.
-- Used by the eligibility worker to scan "what still needs Helix verification".
CREATE INDEX "Participant_giveawayId_pendingEligibility_idx"
  ON "Participant" ("giveawayId")
  WHERE "pendingEligibility" = true;
