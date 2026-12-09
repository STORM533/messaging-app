import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { createClient } from "redis";

export async function connectTestMongo(uri: string, prefix: string) {
  const mongo = mongoose.createConnection(uri, {
    dbName: prefix + randomUUID().replaceAll("-", ""),
    serverSelectionTimeoutMS: 3000,
  });
  try {
    return await mongo.asPromise();
  } catch (error) {
    await mongo.destroy();
    throw error;
  }
}

export async function connectTestRedis(url: string) {
  const redis = createClient({ url });
  await redis.connect();
  return redis;
}
