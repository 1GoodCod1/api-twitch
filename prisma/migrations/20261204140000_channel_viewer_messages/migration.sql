-- Сообщения зрителя на канале (правило «Сообщений в чате» считает всю историю канала)
ALTER TABLE "ChannelViewer" ADD COLUMN "messagesCount" INTEGER NOT NULL DEFAULT 0;

-- История из архива чата: сообщения и активное время (перерывы между сообщениями, не больше 10 минут).
-- Архив мог записать одно сообщение дважды (два розыгрыша одновременно) — берём уникальные.
WITH uniq AS (
  SELECT DISTINCT cm."channelId", cm."twitchUserId", cm."timestamp", cm."message"
  FROM "ChatMessage" cm
),
gaps AS (
  SELECT
    u."channelId",
    u."twitchUserId",
    EXTRACT(EPOCH FROM (u."timestamp" - LAG(u."timestamp") OVER (PARTITION BY u."channelId", u."twitchUserId" ORDER BY u."timestamp"))) AS gap
  FROM uniq u
),
agg AS (
  SELECT
    g."channelId",
    g."twitchUserId",
    COUNT(*)::int AS msgs,
    FLOOR(COALESCE(SUM(LEAST(GREATEST(COALESCE(g.gap, 0), 0), 600)), 0) / 60)::int AS minutes
  FROM gaps g
  GROUP BY g."channelId", g."twitchUserId"
)
INSERT INTO "ChannelViewer" ("streamerId", "twitchUserId", "messagesCount", "watchtimeMinutes", "currentStreak", "bestStreak", "updatedAt")
SELECT s."id", a."twitchUserId", a.msgs, a.minutes, 0, 0, NOW()
FROM agg a
JOIN "Streamer" s ON s."twitchChannelId" = a."channelId"
ON CONFLICT ("streamerId", "twitchUserId") DO UPDATE SET
  "messagesCount" = EXCLUDED."messagesCount",
  "watchtimeMinutes" = GREATEST("ChannelViewer"."watchtimeMinutes", EXCLUDED."watchtimeMinutes");
