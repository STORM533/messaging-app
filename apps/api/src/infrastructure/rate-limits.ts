import { isIP } from "node:net";
import type { RequestHandler, Response } from "express";
import { RateLimiterRedis, RateLimiterRes } from "rate-limiter-flexible";
import type { RedisClientType } from "redis";
import type { loadEnv } from "../config/env.js";

export const rateLimitScopes = [
  "ip",
  "user",
  "guest",
  "socket",
  "room-code",
] as const;
type RateLimitScope = (typeof rateLimitScopes)[number];
type BucketKey = readonly [RateLimitScope, string];
export type LimitFailure =
  { code: "rate_limited"; retryAfter: number } | { code: "unavailable" };

export function createRateLimits(
  redis: RedisClientType,
  env: ReturnType<typeof loadEnv>,
  recordRejection?: (scope: RateLimitScope) => void,
) {
  function bucket(scope: RateLimitScope, points: number) {
    return new RateLimiterRedis({
      storeClient: redis,
      useRedisPackage: true,
      rejectIfRedisNotReady: true,
      keyPrefix: `messaging:limit:${scope}`,
      points,
      duration: env.RATE_LIMIT_WINDOW_SECONDS,
      blockDuration: env.RATE_LIMIT_BLOCK_SECONDS,
    });
  }
  const buckets = {
    ip: bucket("ip", env.RATE_LIMIT_IP_POINTS),
    user: bucket("user", env.RATE_LIMIT_USER_POINTS),
    guest: bucket("guest", env.RATE_LIMIT_GUEST_POINTS),
    socket: bucket("socket", env.RATE_LIMIT_SOCKET_POINTS),
    "room-code": bucket("room-code", env.RATE_LIMIT_ROOM_CODE_POINTS),
  };

  function forwardedOrMappedIp(
    peer: string | undefined,
    forwarded: string | string[] | undefined,
  ) {
    const trusted =
      env.TRUST_PROXY_IP && typeof forwarded === "string" && isIP(forwarded)
        ? forwarded
        : undefined;
    const mapped = (trusted ?? peer)?.match(/^::ffff:(.+)$/i)?.[1];
    return mapped && isIP(mapped) ? mapped : trusted;
  }

  function ip(
    peer: string | undefined,
    forwarded: string | string[] | undefined,
  ): BucketKey {
    return ["ip", forwardedOrMappedIp(peer, forwarded) ?? peer ?? "unknown"];
  }

  const limitHttpByIp: RequestHandler = async (request, response, next) => {
    const key =
      forwardedOrMappedIp(request.ip, request.get("X-Real-IP")) ??
      request.ip ??
      "unknown";
    try {
      await buckets.ip.consume(key);
    } catch (error) {
      replyToLimit(response, limitFailure(error, "ip"));
      return;
    }
    next();
  };

  async function check(
    ...keys: BucketKey[]
  ): Promise<LimitFailure | undefined> {
    for (const [scope, key] of keys) {
      try {
        await buckets[scope].consume(key);
      } catch (error) {
        return limitFailure(error, scope);
      }
    }
  }

  function limitFailure(error: unknown, scope: RateLimitScope): LimitFailure {
    if (error instanceof RateLimiterRes) {
      recordRejection?.(scope);
      return {
        code: "rate_limited",
        retryAfter: Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
      };
    }
    return { code: "unavailable" };
  }

  return { ip, check, limitHttpByIp };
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
