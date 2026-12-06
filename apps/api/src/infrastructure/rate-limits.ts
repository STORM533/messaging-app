import { isIP } from "node:net";
import type { Response } from "express";
import { RateLimiterRedis, RateLimiterRes } from "rate-limiter-flexible";
import type { RedisClientType } from "redis";
import type { loadEnv } from "../config/env.js";

type Bucket = "ip" | "user" | "guest" | "socket" | "room-code";
type BucketKey = readonly [Bucket, string];
export type LimitFailure =
  { code: "rate_limited"; retryAfter: number } | { code: "unavailable" };

export function createRateLimits(
  redis: RedisClientType,
  env: ReturnType<typeof loadEnv>,
) {
  const points: Record<Bucket, number> = {
    ip: env.RATE_LIMIT_IP_POINTS,
    user: env.RATE_LIMIT_USER_POINTS,
    guest: env.RATE_LIMIT_GUEST_POINTS,
    socket: env.RATE_LIMIT_SOCKET_POINTS,
    "room-code": env.RATE_LIMIT_ROOM_CODE_POINTS,
  };
  const buckets = new Map<Bucket, RateLimiterRedis>();
  for (const scope of Object.keys(points) as Bucket[]) {
    buckets.set(
      scope,
      new RateLimiterRedis({
        storeClient: redis,
        useRedisPackage: true,
        rejectIfRedisNotReady: true,
        keyPrefix: `messaging:limit:${scope}`,
        points: points[scope],
        duration: env.RATE_LIMIT_WINDOW_SECONDS,
        blockDuration: env.RATE_LIMIT_BLOCK_SECONDS,
      }),
    );
  }

  function ip(
    peer: string | undefined,
    forwarded: string | string[] | undefined,
  ): BucketKey {
    const address =
      env.TRUST_PROXY_IP && typeof forwarded === "string" && isIP(forwarded)
        ? forwarded
        : peer;
    const plain = address?.replace(/^::ffff:/i, "");
    return ["ip", plain && isIP(plain) ? plain : (address ?? "unknown")];
  }

  async function check(
    ...keys: BucketKey[]
  ): Promise<LimitFailure | undefined> {
    try {
      for (const [scope, key] of keys) await buckets.get(scope)!.consume(key);
    } catch (error) {
      if (error instanceof RateLimiterRes)
        return {
          code: "rate_limited",
          retryAfter: Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
        };
      return { code: "unavailable" };
    }
  }

  return { ip, check };
}

export type RateLimits = ReturnType<typeof createRateLimits>;

export function replyToLimit(response: Response, failure: LimitFailure) {
  response.set("Cache-Control", "no-store");
  if (failure.code === "rate_limited") {
    const { retryAfter } = failure;
    response.set("Retry-After", String(retryAfter));
    response.status(429).json({ status: failure.code, retryAfter });
  } else {
    response.status(503).json({ status: failure.code });
  }
}

export function limitConnectError(failure: LimitFailure) {
  return Object.assign(new Error(failure.code), { data: failure });
}
