-- Атомарная батч-регистрация участников ПУБЛИЧНОГО розыгрыша.
-- Оптимизация для высоких нагрузок (80k+ зрителей).

local idsKey   = KEYS[1]
local namesKey = KEYS[2]
local ttl      = tonumber(ARGV[1])

local totalAdded = 0
local results = {}

for i = 2, #ARGV, 2 do
    local userId = ARGV[i]
    local member = ARGV[i+1]
    
    if redis.call('SADD', idsKey, userId) == 1 then
        redis.call('SADD', namesKey, member)
        totalAdded = totalAdded + 1
        table.insert(results, 1)
    else
        table.insert(results, 0)
    end
end

local count = redis.call('SCARD', namesKey)
if totalAdded > 0 and count == totalAdded then
    redis.call('EXPIRE', idsKey, ttl)
    redis.call('EXPIRE', namesKey, ttl)
end

return { count, results }
