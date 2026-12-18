# API configuration

The API validates its process environment before starting. Supply secrets through
the runtime environment. Local environment files are ignored by Git, and
`.env.example` provides blank placeholders for connection strings.

The local `.env` can be empty when you run Compose with its defaults.
Compose supplies private datastore URLs, the app port, a 30-minute room
lifetime, and shared rate-limit defaults. Values in `.env` can override
the public port, room lifetime, and limits. To enable sign-in or guest
rooms, supply the required authentication settings through `.env` or an
explicit private environment file.

| Variable | Behavior |
| --- | --- |
| `NODE_ENV` | `development`, `test` or `production`. Defaults to `development`. |
| `PORT` | API listening port. Decimal integer from 1 through 65535. Defaults to 3000. |
| `MONGODB_URI` | Required MongoDB connection string for the selected database. |
| `REDIS_URL` | Required Redis URL using `redis:` or `rediss:`. |

Compose provides internal service URLs to the API. Its private MongoDB
service runs a single-member replica set named `rs0`. The one-time
`mongo-init` service initializes it on the existing data volume so the API
can use transactions. For direct development, set
the environment variables before running `npm run dev:api`, or populate an
ignored `.env` and use Node's explicit env-file startup from the repository
root:

```sh
node --env-file=.env --watch --import tsx apps/api/src/server.ts
```

If a variable is present in both the process environment and the file, the
process environment takes precedence. Invalid settings are reported by field
name. Google sign-in requires the three Google values and an app signing key.
Rooms can run with only an app origin and signing key.

The browser development server proxies account, chat, room, and Socket.IO
traffic to `http://127.0.0.1:3000`. Set `MESSAGING_API_TARGET` on the Vite
process if the API listens elsewhere. Set the API's `APP_ORIGIN` to the
browser URL and use that origin for its registered Google callback. Compose
serves the UI and API through the same Nginx origin.

## Google sign-in

| Variable | Behavior |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Google OAuth web application client ID. |
| `GOOGLE_CLIENT_SECRET` | Server-only OAuth client secret. |
| `GOOGLE_CALLBACK_URL` | The exact registered URL. Use `http://localhost:8080/auth/callback` for the default local Compose port and HTTPS on the deployed domain. |
| `APP_JWT_KEY` | Base64url-encoded 32-byte random key for the app's signed credentials. Keep it stable across app instances and restarts. |

Keep the client secret and JWT key in an ignored, private environment file
or the deployment's secret store. With a local Compose env file outside
the checkout, start the stack using:

```sh
docker compose --env-file /path/to/private/auth.env up --build -d
```

In the browser, open `http://localhost:8080/auth/login`. A completed
Google sign-in creates a user and sets a Secure, HttpOnly refresh
cookie. A browser navigation returns to the web page. The API can then
issue an in-memory access token through a same-origin `POST /auth/refresh`.
Access tokens last 15 minutes. Refresh families expire 30 days after
sign-in, and any replay of a rotated refresh token revokes its family.
The browser uses Web Locks to serialize refresh requests across tabs.
Use a browser with Web Locks support on localhost or HTTPS.

For the hosted app, register `https://storm-messaging.duckdns.org/auth/callback`
on a separate Google Web application client. Give each API replica the same
server-side configuration through the AWS runtime secret. The browser
continues to use the same origin for the app and its callback. [Hosted Google setup](../infra/aws/demo-host.md#duckdns-and-hosted-google-sign-in)

## Guest rooms

| Variable | Behavior |
| --- | --- |
| `APP_ORIGIN` | Exact browser origin, normally `http://localhost:8080` locally. If a Google callback is configured, the API can derive the origin from it. An explicitly supplied origin must match the callback. |
| `APP_JWT_KEY` | Base64url-encoded 32-byte app signing key. Use the same key for all instances and store it in the private runtime environment. |
| `ROOM_TTL_SECONDS` | Initial room lifetime, from 1 to 86,400 seconds. Defaults to 1,800. Hosts can extend a room up to 24 hours after creation. Empty rooms may close sooner. |

Set the app origin and signing key together for guest-only development.
Leave all authentication settings empty for the health-only setup.
Guests in a room use individually signed credentials. A credential stays
usable only while its room and seat are both active in Redis.

## Shared rate limits

The app checks Redis before admitting protected REST requests and Socket.IO
events. An exhausted REST budget returns HTTP 429 and a `Retry-After` header.
A socket rejection reports `code: "rate_limited"` and `retryAfter` in seconds.
A Redis limiter failure returns `unavailable` and prevents the operation.

| Variable | Default and scope |
| --- | --- |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` seconds per window. |
| `RATE_LIMIT_BLOCK_SECONDS` | `90` seconds of blocking on budget exhaustion. |
| `RATE_LIMIT_IP_POINTS` | `480` REST requests, namespace handshakes and events per client IP. |
| `RATE_LIMIT_USER_POINTS` | `180` authenticated requests, handshakes and events per account. |
| `RATE_LIMIT_SOCKET_POINTS` | `120` events per connected namespace socket. |
| `RATE_LIMIT_GUEST_POINTS` | `120` authenticated guest requests, handshakes and events per seat. |
| `RATE_LIMIT_ROOM_CODE_POINTS` | `40` new admission attempts per validly formatted room code. A valid guest can reclaim its own seat under its IP and guest budgets. |
| `TRUST_PROXY_IP` | `false` for direct API traffic. Compose enables this setting for private API replicas behind Nginx, which overwrites `X-Real-IP`. |

Health and readiness probes do not consume rate-limit points.

To run the integration suites, point `TEST_AUTH_MONGODB_URI` and
`TEST_OIDC_REDIS_URL` at disposable local services. Set
`TEST_CHAT_MONGODB_URI` to a disposable MongoDB replica set, then run
`npm test`. The Google issuer is simulated during automated tests.

## Message changes and local logs

Account chat edits use the existing 2,000-byte UTF-8 limit and a fixed
15-minute server window. They require no new credentials, indexes or
migration. The MongoDB replica set, socket quotas and scheduled backup
write guard apply to edits and deletions.

Only the optional [logging overlay](monitoring.md#private-request-logs-on-local-linux-docker)
uses `MESSAGING_SYSLOG_PORT` (UDP 15140 on loopback by default). The base
stack, production and the existing OpsPilot overlay do not enable it.

## Browser session storage

Web Locks serialize token rotation. BroadcastChannel coordinates account
changes and sign-out. The local storage entry `murmur-logout-pending`
contains only a family identifier while revocation is outstanding. Keep
the refresh cookie HttpOnly. No additional server variables or database
migration are required for the session and chat recovery changes.
