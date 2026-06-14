-- Атомарная регистрация участника ПУБЛИЧНОГО (эфемерного) розыгрыша.
-- Точный дедуп по twitchUserId через SET (без хэша/коллизий — раньше был bitmap).
-- 1 участие = 1 выигрыш: повторные сообщения того же userId игнорируются.

local idsKey   = KEYS[1]  -- pubg:ids:{id}   (SET twitchUserId)
local namesKey = KEYS[2]  -- pubg:names:{id} (SET "{userId}\t{username}" — показ/жеребьёвка)

local userId = ARGV[1]
local member = ARGV[2]
local ttl    = tonumber(ARGV[3])

-- SADD вернёт 0, если userId уже был — значит дубль.
if redis.call('SADD', idsKey, userId) == 0 then
    return 0
end
redis.call('EXPIRE', idsKey, ttl)

redis.call('SADD', namesKey, member)
redis.call('EXPIRE', namesKey, ttl)

-- Возвращаем новый размер пула (SCARD) — экономит отдельный round-trip на регистрацию.
return redis.call('SCARD', namesKey)
