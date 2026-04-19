-- Атомарная проверка и регистрация участника в ДВУХ розыгрышах одновременно
-- Оптимизация для случая, когда у стримера 2 активных розыгрыша в одном чате

-- KEYS[1-3] - для первого розыгрыша
local bitmapKey1 = KEYS[1]      -- giveaway:bitmap:{giveawayId1}
local setKey1 = KEYS[2]          -- giveaway:participants:{giveawayId1}
local countKey1 = KEYS[3]        -- giveaway:count:eligible:{giveawayId1}

-- KEYS[4-6] - для второго розыгрыша
local bitmapKey2 = KEYS[4]      -- giveaway:bitmap:{giveawayId2}
local setKey2 = KEYS[5]          -- giveaway:participants:{giveawayId2}
local countKey2 = KEYS[6]        -- giveaway:count:eligible:{giveawayId2}

-- ARGV[1-4] - для первого розыгрыша
local bitOffset1 = tonumber(ARGV[1])
local twitchUserId = ARGV[2]
local isEligible1 = ARGV[3]
local ttl = tonumber(ARGV[4])

-- ARGV[5-6] - для второго розыгрыша
local bitOffset2 = tonumber(ARGV[5])
local isEligible2 = ARGV[6]

-- Проверяем оба розыгрыша
local existed1 = redis.call('GETBIT', bitmapKey1, bitOffset1)
local existed2 = redis.call('GETBIT', bitmapKey2, bitOffset2)

local registered1 = 0
local registered2 = 0

-- Регистрируем в первом розыгрыше, если еще не участвовал
if existed1 == 0 then
    redis.call('SETBIT', bitmapKey1, bitOffset1, 1)
    redis.call('EXPIRE', bitmapKey1, ttl)
    
    redis.call('SADD', setKey1, twitchUserId)
    redis.call('EXPIRE', setKey1, ttl)
    
    if isEligible1 == "1" then
        redis.call('INCR', countKey1)
        redis.call('EXPIRE', countKey1, ttl)
    end
    
    registered1 = 1
end

-- Регистрируем во втором розыгрыше, если еще не участвовал
if existed2 == 0 then
    redis.call('SETBIT', bitmapKey2, bitOffset2, 1)
    redis.call('EXPIRE', bitmapKey2, ttl)
    
    redis.call('SADD', setKey2, twitchUserId)
    redis.call('EXPIRE', setKey2, ttl)
    
    if isEligible2 == "1" then
        redis.call('INCR', countKey2)
        redis.call('EXPIRE', countKey2, ttl)
    end
    
    registered2 = 1
end

-- Возвращаем массив: [registered1, registered2]
return {registered1, registered2}
