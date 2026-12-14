CREATE TABLE "StreamerSite" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL DEFAULT '',
    "logo" TEXT NOT NULL DEFAULT '',
    "inWheel" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StreamerSite_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StreamerSite_streamerId_name_key" ON "StreamerSite"("streamerId", "name");
CREATE INDEX "StreamerSite_streamerId_sortOrder_idx" ON "StreamerSite"("streamerId", "sortOrder");

ALTER TABLE "StreamerSite" ADD CONSTRAINT "StreamerSite_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "Streamer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
