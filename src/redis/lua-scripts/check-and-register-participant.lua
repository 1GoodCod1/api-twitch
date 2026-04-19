-- Атомарная проверка и регистрация участника в розыгрыше
-- Использует bitmap для быстрой дедупликации

local bitmapKey = KEYS[1]      -- giveaway:bitmap:{giveawayId}
local setKey = KEYS[2]          -- giveaway:participants:{giveawayId}
local countKey = KEYS[3]        -- giveaway:count:eligible:{giveawayId}

local bitOffset = tonumber(ARGV[1])  -- hash(twitchUserId) % BITMAP_SIZE
local twitchUserId = ARGV[2]
local isEligible = ARGV[3]      -- "1" or "0"
local ttl = tonumber(ARGV[4])   -- TTL in seconds (24 hours)

-- Проверяем, участвовал ли пользователь ранее
local existed = redis.call('GETBIT', bitmapKey, bitOffset)
if existed == 1 then
    return 0  -- Уже участвовал
end

-- Регистрируем участника
redis.call('SETBIT', bitmapKey, bitOffset, 1)
redis.call('EXPIRE', bitmapKey, ttl)

redis.call('SADD', setKey, twitchUserId)
redis.call('EXPIRE', setKey, ttl)

-- Если участник eligible, увеличиваем счетчик
if isEligible == "1" then
    redis.call('INCR', countKey)
    redis.call('EXPIRE', countKey, ttl)
end

return 1  -- Успешно зарегистрирован
