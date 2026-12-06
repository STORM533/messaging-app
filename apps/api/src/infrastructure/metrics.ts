import { Counter, Gauge, Histogram, Registry } from "prom-client";
import { rateLimitScopes } from "./rate-limits.js";

const messageModes = ["chat", "room"] as const;
const methods = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);
const probeRoutes = new Set(["/health", "/healthz", "/readyz", "/metrics"]);
const socketAuthReasons = [
  "socket_credential",
  "socket_origin",
  "socket_expired",
  "room_access",
] as const;
const httpAuthReasons = [
  "refresh_session",
  "http_credential",
  "http_origin",
  "oidc_rejected",
  "oidc_unavailable",
] as const;

interface MetricsSources {
  checkMongo: () => Promise<boolean>;
  checkRedis: () => Promise<boolean>;
  activeRooms: () => Promise<number>;
}

export function createMetrics({
  checkMongo,
  checkRedis,
  activeRooms,
}: MetricsSources) {
  const registry = new Registry();
  const registers = [registry];
  const connections = new Gauge({
    name: "ws_connections_active",
    help: "Current Engine.IO WebSocket transports on this API replica",
    registers,
  });
  const messages = new Counter({
    name: "messages_total",
    help: "Newly stored messages, excluding idempotent retries",
    labelNames: ["mode"] as const,
    registers,
  });
  const delivery = new Histogram({
    name: "message_delivery_seconds",
    help: "Seconds from just before message storage to return from Socket.IO broadcast emit for new messages; excludes asynchronous Redis publish completion and client receipt",
    labelNames: ["mode"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.5, 1, 2.5, 5],
    registers,
  });
  const http = new Histogram({
    name: "http_request_duration_seconds",
    help: "Seconds to finish an application HTTP response, excluding health and metrics endpoints",
    labelNames: ["method", "route", "status"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers,
  });
  const httpResponses = new Counter({
    name: "http_responses_total",
    help: "Finished application HTTP responses by 5xx outcome, excluding health and metrics endpoints",
    labelNames: ["outcome"] as const,
    registers,
  });
  const rateLimited = new Counter({
    name: "rate_limited_total",
    help: "Rate limit rejections attributed to the first exhausted scope",
    labelNames: ["scope"] as const,
    registers,
  });
  const authFailures = new Counter({
    name: "auth_failures_total",
    help: "HTTP and socket authentication and origin rejections by fixed reason",
    labelNames: ["reason"] as const,
    registers,
  });
  new Gauge({
    name: "rooms_active",
    help: "Unexpired guest room records in shared Redis; NaN when sampling cannot complete",
    registers,
    async collect() {
      this.set(await activeRooms());
    },
  });
  for (const [name, probe] of [
    ["mongo", checkMongo],
    ["redis", checkRedis],
  ] as const) {
    new Gauge({
      name: `${name}_up`,
      help: `Whether this API replica can ping ${name} within the readiness deadline`,
      registers,
      async collect() {
        this.set(Number(await probe()));
      },
    });
  }
  for (const mode of messageModes) {
    messages.inc({ mode }, 0);
    delivery.zero({ mode });
  }
  for (const scope of rateLimitScopes) rateLimited.inc({ scope }, 0);
  for (const reason of [...socketAuthReasons, ...httpAuthReasons])
    authFailures.inc({ reason }, 0);
  httpResponses.inc({ outcome: "5xx" }, 0);
  httpResponses.inc({ outcome: "other" }, 0);

  return {
    contentType: registry.contentType,
    render: () => registry.metrics(),
    setConnections: (count: number) => connections.set(count),
    messageStored: (mode: (typeof messageModes)[number]) =>
      messages.inc({ mode }),
    startDelivery: (mode: (typeof messageModes)[number]) =>
      delivery.startTimer({ mode }),
    rateLimited: (scope: (typeof rateLimitScopes)[number]) =>
      rateLimited.inc({ scope }),
    socketAuthFailure(reason: (typeof socketAuthReasons)[number]) {
      authFailures.inc({ reason });
    },
    observeHttp(
      method: string,
      route: string,
      status: number,
      seconds: number,
    ) {
      if (probeRoutes.has(route)) return;
      http.observe(
        { method: methods.has(method) ? method : "OTHER", route, status },
        seconds,
      );
      httpResponses.inc({
        outcome: status >= 500 && status < 600 ? "5xx" : "other",
      });
      if (status === 401) {
        authFailures.inc({
          reason:
            route === "/auth/refresh" ? "refresh_session" : "http_credential",
        });
      } else if (
        status === 403 &&
        (route === "/auth/refresh" ||
          route === "/auth/logout" ||
          route.startsWith("/rooms"))
      ) {
        authFailures.inc({ reason: "http_origin" });
      } else if (status === 400 && route === "/auth/callback") {
        authFailures.inc({ reason: "oidc_rejected" });
      } else if (
        status === 503 &&
        (route === "/auth/login" || route === "/auth/callback")
      ) {
        authFailures.inc({ reason: "oidc_unavailable" });
      }
    },
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
