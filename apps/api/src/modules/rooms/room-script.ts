// All keys are local to the single Redis datastore. The member set bounds
// the identities examined by each operation.
export const roomScript = `
local room, members, messages = KEYS[1], KEYS[2], KEYS[3]
local action, actor, device, data = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local lease = tonumber(ARGV[5])
local time = redis.call("TIME")
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local function guest(id) return room .. ":guest:" .. id end
local function numberGuest(id, seat)
  if not seat.number then
    seat.number = redis.call("HINCRBY", room, "guestSequence", 1)
    redis.call("SET", guest(id), cjson.encode(seat), "KEEPTTL")
  end
  return seat
end
local function remove(id)
  redis.call("SREM", members, id)
  redis.call("DEL", guest(id))
end
local function close(ids)
  for _, id in ipairs(ids) do redis.call("DEL", guest(id)) end
  redis.call("DEL", room, members, messages)
end

if action == "create" then
  if redis.call("EXISTS", room) == 1 then return {"collision"} end
  local limit = math.floor(now / 1000) * 1000 + 86400000
  redis.call("HSET", room, "hostGuestId", actor, "expiresAt", math.min(limit, now + tonumber(data)),
    "maxExpiresAt", limit, "locked", "0", "sequence", "0")
  redis.call("SADD", members, actor)
  numberGuest(actor, {deadline=now+lease, devices={}})
elseif redis.call("EXISTS", room) == 0 then
  return {"closed"}
end

local expires = tonumber(redis.call("HGET", room, "expiresAt"))
local ids = redis.call("SMEMBERS", members)
if expires <= now then
  close(ids)
  return {"closed"}
end
local active = {}
local pruned = false
for _, id in ipairs(ids) do
  local value = redis.call("GET", guest(id))
  local seat = value and cjson.decode(value)
  if seat and seat.deadline > now then active[id] = numberGuest(id, seat)
  else
    remove(id)
    pruned = true
  end
end

ids = redis.call("SMEMBERS", members)
if #ids == 0 then
  close(ids)
  return {"closed"}
end

local function align()
  local last = 0
  for _, seat in pairs(active) do last = math.max(last, seat.deadline) end
  local cutoff = math.min(last, expires)
  redis.call("PEXPIREAT", room, cutoff)
  redis.call("PEXPIREAT", members, cutoff)
  redis.call("PEXPIREAT", messages, cutoff)
  for id in pairs(active) do redis.call("PEXPIREAT", guest(id), cutoff) end
end

local seat = active[actor]
local code = "ok"
local history = {}
local message = ""
local inserted = 0
if action == "admit" then
  if redis.call("HGET", room, "locked") == "1" then code = "locked"
  elseif #ids >= 5 then code = "full"
  else
    seat = numberGuest(actor, {deadline=now+lease, devices={}})
    active[actor] = seat
    table.insert(ids, actor)
    redis.call("SADD", members, actor)
  end
elseif action ~= "create" and action ~= "inspect" then
  if not seat then code = "unauthorized"
  elseif action == "attach" then
    for id, deadline in pairs(seat.devices) do
      if deadline <= now then seat.devices[id] = nil end
    end
    seat.devices[device] = now + lease
    seat.deadline = now + lease
    redis.call("SET", guest(actor), cjson.encode(seat))
  elseif action == "rejoin" then
    -- A retry can reclaim only the existing reservation.
  elseif not seat.devices[device] or seat.devices[device] <= now then
    code = "unauthorized"
  elseif action == "leave" or action == "remove" or action == "end" then
    if action ~= "leave" and redis.call("HGET", room, "hostGuestId") ~= actor then
      code = "forbidden"
    elseif action == "remove" and (data == actor or not active[data]) then
      code = "invalid_guest"
    else
      if action == "end" then
        close(ids)
        return {"ended"}
      end
      local target = action == "leave" and actor or data
      remove(target)
      active[target] = nil
      ids = redis.call("SMEMBERS", members)
      if #ids == 0 then
        close(ids)
        return {"empty"}
      end
    end
  elseif action == "touch" or action == "detach" then
    local last = 0
    for id, deadline in pairs(seat.devices) do
      if deadline <= now then seat.devices[id] = nil end
    end
    if action == "touch" then seat.devices[device] = now + lease
    else seat.devices[device] = nil end
    for _, deadline in pairs(seat.devices) do last = math.max(last, deadline) end
    seat.deadline = last > 0 and last or now + lease
    redis.call("SET", guest(actor), cjson.encode(seat))
  elseif action == "lock" or action == "extend" then
    if redis.call("HGET", room, "hostGuestId") ~= actor then code = "forbidden"
    elseif action == "lock" then redis.call("HSET", room, "locked", data)
    else
      local limit = tonumber(redis.call("HGET", room, "maxExpiresAt"))
      expires = math.max(expires, math.min(limit, expires + tonumber(data)))
      redis.call("HSET", room, "expiresAt", expires)
    end
  elseif action == "history" then
    history = redis.call("LRANGE", messages, 0, -1)
  elseif action == "send" then
    local payload = cjson.decode(data)
    for _, encoded in ipairs(redis.call("LRANGE", messages, 0, -1)) do
      local prior = cjson.decode(encoded)
      if prior.guestId == actor and prior.clientMsgId == payload.clientMsgId then
        if prior.body ~= payload.body then code = "message_id_conflict"
        else message = encoded end
        break
      end
    end
    if code == "ok" and message == "" then
      payload.sequence = redis.call("HINCRBY", room, "sequence", 1)
      payload.guestNumber = seat.number
      message = cjson.encode(payload)
      redis.call("RPUSH", messages, message)
      redis.call("LTRIM", messages, -200, -1)
      inserted = 1
    end
  end
end

if pruned or (action ~= "inspect" and action ~= "history" and action ~= "view" and action ~= "rejoin") then align() end
if code ~= "ok" then return {code} end
local devices = {}
for _, member in pairs(active) do
  for id, deadline in pairs(member.devices) do
    if deadline > now then table.insert(devices, id) end
  end
end
local guestNumbers = {}
for _, id in ipairs(ids) do table.insert(guestNumbers, active[id].number) end
return {"ok", redis.call("HGET", room, "hostGuestId"), tostring(expires),
  redis.call("HGET", room, "locked"), ids, history, message, inserted, devices, guestNumbers}
`;
