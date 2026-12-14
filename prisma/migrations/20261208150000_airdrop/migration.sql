-- Аирдроп: кейсы стримера и история открытий
CREATE TABLE "AirdropCrate" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "slot" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "paletteId" TEXT NOT NULL,
    "autoChances" BOOLEAN NOT NULL DEFAULT true,
    "items" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AirdropCrate_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AirdropDrop" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "crateSlot" INTEGER NOT NULL,
    "crateName" TEXT NOT NULL,
    "crateColor" TEXT NOT NULL,
    "item" JSONB NOT NULL,
    "chancePct" DOUBLE PRECISION NOT NULL,
    "droppedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AirdropDrop_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AirdropCrate_streamerId_slot_key" ON "AirdropCrate"("streamerId", "slot");
CREATE INDEX "AirdropDrop_streamerId_droppedAt_idx" ON "AirdropDrop"("streamerId", "droppedAt");

ALTER TABLE "AirdropCrate" ADD CONSTRAINT "AirdropCrate_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AirdropDrop" ADD CONSTRAINT "AirdropDrop_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
