import type { RedisClientType } from "redis";

const lifetimeMs = 30_000;

// The Redis clock gives all app instances the same expiry reference.
const updateScript = `
local time = redis.call("TIME")
local now = time[1] * 1000 + math.floor(time[2] / 1000)
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)
local previous = redis.call("ZCARD", KEYS[1]) > 0

if ARGV[1] == "touch" then
  local lifetime = tonumber(ARGV[3])
  redis.call("ZADD", KEYS[1], now + lifetime, ARGV[2])
  redis.call("PEXPIRE", KEYS[1], lifetime)
elseif ARGV[1] == "leave" then
  redis.call("ZREM", KEYS[1], ARGV[2])
end

local online = redis.call("ZCARD", KEYS[1]) > 0
return {online and 1 or 0, previous ~= online and 1 or 0}
`;

export function createPresence(redis: Pick<RedisClientType, "eval">) {
  async function run(
    userId: string,
    action: "touch" | "leave" | "read",
    deviceId = "",
  ) {
    const reply: unknown = await redis.eval(updateScript, {
      keys: [`presence:${userId}`],
      arguments: [action, deviceId, String(lifetimeMs)],
    });
    if (!Array.isArray(reply) || reply.length !== 2) {
      throw new Error("Invalid presence response");
    }
    return { online: reply[0] === 1, changed: reply[1] === 1 };
  }

  return {
    touch: (userId: string, deviceId: string) => run(userId, "touch", deviceId),
    leave: (userId: string, deviceId: string) => run(userId, "leave", deviceId),
    read: (userId: string) => run(userId, "read"),
  };
}
