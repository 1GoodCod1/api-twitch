local bitmapKey = KEYS[1] 
local namesKey  = KEYS[2] 

local bitOffset = tonumber(ARGV[1]) 
local member    = ARGV[2]          
local ttl       = tonumber(ARGV[3]) 

local existed = redis.call('GETBIT', bitmapKey, bitOffset)
if existed == 1 then
    return 0
end

redis.call('SETBIT', bitmapKey, bitOffset, 1)
redis.call('EXPIRE', bitmapKey, ttl)

redis.call('SADD', namesKey, member)
redis.call('EXPIRE', namesKey, ttl)

-- Возвращаем новый размер пула (SCARD) — экономит отдельный round-trip на регистрацию.
return redis.call('SCARD', namesKey) 
