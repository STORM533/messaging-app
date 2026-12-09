import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { RequestHandler } from "express";
import type { Metrics } from "../infrastructure/metrics.js";

export interface RequestLog {
  event: "http_request";
  requestId: string;
  userId?: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

export function requestLogging(
  writeRequestLog: (record: RequestLog) => void,
  metrics?: Metrics,
): RequestHandler {
  return (request, response, next) => {
    const requestId = randomUUID();
    const started = performance.now();
    response.setHeader("X-Request-Id", requestId);
    response.once("finish", () => {
      const path: unknown = request.route?.path;
      const userId: unknown = response.locals.userId;
      const route = typeof path === "string" ? path : "unmatched";
      const durationMs = performance.now() - started;
      metrics?.observeHttp(
        request.method,
        route,
        response.statusCode,
        durationMs / 1000,
      );
      writeRequestLog({
        event: "http_request",
        requestId,
        ...(typeof userId === "string" && { userId }),
        method: request.method,
        route,
        status: response.statusCode,
        durationMs: Math.round(durationMs),
      });
    });
    next();
  };
}
