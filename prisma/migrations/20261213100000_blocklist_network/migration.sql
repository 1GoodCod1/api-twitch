-- Общий чёрный список стримеров (по желанию)
ALTER TABLE "Streamer" ADD COLUMN "blocklistShare" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Streamer" ADD COLUMN "networkBlockMin" INTEGER NOT NULL DEFAULT 0;
