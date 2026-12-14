-- Хеш IP участника раздачи (сам адрес не храним) — для радара твинков
ALTER TABLE "SkinDropEntry" ADD COLUMN "ipHash" TEXT;
CREATE INDEX "SkinDropEntry_dropId_ipHash_idx" ON "SkinDropEntry"("dropId", "ipHash");
