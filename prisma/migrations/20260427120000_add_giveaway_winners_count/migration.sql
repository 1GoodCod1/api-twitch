-- Добавляем поле winnersCount: сколько победителей нужно выбрать в розыгрыше.
-- Default 1 → существующие розыгрыши не меняют поведения.
-- Реальная валидация диапазона (1..3) живёт в DTO, чтобы можно было поднять
-- лимит без миграции, если в будущем добавим планы.
ALTER TABLE "Giveaway"
  ADD COLUMN "winnersCount" INTEGER NOT NULL DEFAULT 1;

-- Если в settings.winnerCount уже было число — забираем оттуда, clamp 1..3.
UPDATE "Giveaway"
SET "winnersCount" = LEAST(3, GREATEST(1, ("settings" ->> 'winnerCount')::INTEGER))
WHERE "settings" ? 'winnerCount'
  AND ("settings" ->> 'winnerCount') ~ '^[0-9]+$';
