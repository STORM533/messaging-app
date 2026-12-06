import mongoose from "mongoose";
import { z } from "zod";

function isMongoUri(value: string): boolean {
  try {
    new mongoose.mongo.MongoClient(value);
    return true;
  } catch {
    return false;
  }
}

function isRedisUrl(value: string): boolean {
  try {
    const url = new URL(value);
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return (
      (url.protocol === "redis:" || url.protocol === "rediss:") &&
      url.hostname.length > 0 &&
      /^\/?\d*$/.test(url.pathname) &&
      Number.isSafeInteger(Number(url.pathname.slice(1)))
    );
  } catch {
    return false;
  }
}

function positiveInt(fallback: number, max: number) {
  return z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(max))
    .default(fallback);
}

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(65535))
    .default(3000),
  ROOM_TTL_SECONDS: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(86400))
    .default(1800),
  MONGODB_URI: z.string().min(1).refine(isMongoUri),
  REDIS_URL: z.string().min(1).refine(isRedisUrl),
  TRUST_PROXY_IP: z
    .enum(["false", "true"])
    .default("false")
    .transform((value) => value === "true"),
  RATE_LIMIT_WINDOW_SECONDS: positiveInt(60, 3600),
  RATE_LIMIT_BLOCK_SECONDS: positiveInt(90, 3600),
  RATE_LIMIT_IP_POINTS: positiveInt(480, 100_000),
  RATE_LIMIT_USER_POINTS: positiveInt(180, 100_000),
  RATE_LIMIT_SOCKET_POINTS: positiveInt(120, 100_000),
  RATE_LIMIT_GUEST_POINTS: positiveInt(120, 100_000),
  RATE_LIMIT_ROOM_CODE_POINTS: positiveInt(40, 100_000),
});

export function loadEnv(source: NodeJS.ProcessEnv) {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const fields = [
      ...new Set(result.error.issues.map((issue) => issue.path.join("."))),
    ];
    throw new Error(`Invalid API environment: ${fields.join(", ")}`);
  }

  return result.data;
}
