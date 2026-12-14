-- Условия входа в раздачу: вход всегда через Twitch, плюс трейд-ссылка и/или логин на сайте
ALTER TABLE "SkinDrop" ADD COLUMN "needTrade" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "SkinDrop" ADD COLUMN "needSiteLogin" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SkinDropEntry" ADD COLUMN "siteLogin" TEXT;
ALTER TABLE "SkinDropWinner" ADD COLUMN "siteLogin" TEXT;

UPDATE "SkinDrop" SET "needTrade" = ("delivery" = 'STEAM_TRADE'), "needSiteLogin" = ("delivery" = 'SITE_LOGIN');

-- В старых раздачах «по логину» логин лежал в deliveryValue
UPDATE "SkinDropEntry" e SET "siteLogin" = e."deliveryValue", "deliveryValue" = NULL
  FROM "SkinDrop" d WHERE d."id" = e."dropId" AND d."delivery" = 'SITE_LOGIN';
UPDATE "SkinDropWinner" w SET "siteLogin" = w."deliveryValue", "deliveryValue" = NULL
  FROM "SkinDrop" d WHERE d."id" = w."dropId" AND d."delivery" = 'SITE_LOGIN';
