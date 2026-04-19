-- Быстрая проверка участия в розыгрыше через bitmap
-- Используется для дедупликации без регистрации

local bitmapKey = KEYS[1]       -- giveaway:bitmap:{giveawayId}
local bitOffset = tonumber(ARGV[1])  -- hash(twitchUserId) % BITMAP_SIZE

-- Проверяем, участвовал ли пользователь
local existed = redis.call('GETBIT', bitmapKey, bitOffset)

return existed  -- 0 = не участвовал, 1 = участвовал
