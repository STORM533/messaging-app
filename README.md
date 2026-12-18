# Messaging App

Messaging App supports persistent direct and group chats and temporary
guest rooms. Use the React interface for Google sign-in, account chats,
or an account-free room. MongoDB stores persistent chat. Redis coordinates
live delivery, rate limits, and expiring guest rooms.

## Hosted deployment

Open [storm-messaging.duckdns.org](https://storm-messaging.duckdns.org) over HTTPS.
Use Google sign-in for persistent chats or open a guest room without an account.
One EC2 host in Mumbai runs Nginx, three API replicas, and private Redis.
MongoDB Atlas stores persistent data. The host uses one stable IPv4 for both
DuckDNS and the Atlas access list. Operators reach SSH and metrics privately
through AWS Systems Manager. [AWS runbook](infra/aws/demo-host.md#longer-running-deployment-on-the-free-plan)

## Run locally with Compose

With Docker and Compose installed, run from the repository root:

```sh
docker compose up --build -d
curl -fsS http://127.0.0.1:8080/health
```

Open [http://localhost:8080](http://localhost:8080) in a browser.
Only Nginx publishes a host port. It routes requests and WebSocket upgrades to
three API replicas. Set `MESSAGING_PORT` before startup to use a different
loopback port. MongoDB and Redis stay on the private data network. Check
readiness on replica 1 with this command:

```sh
docker compose exec -T --index 1 app node -e 'fetch("http://127.0.0.1:3000/readyz").then(async r => { console.log(r.status, await r.text()); process.exitCode = r.ok ? 0 : 1 })'
```

The API is live while its HTTP server responds. Readiness requires MongoDB,
Redis, and active adapter connections when WebSockets are enabled. Use
`docker compose down` to stop the stack
and keep its MongoDB volume. To enable local sign-in, follow the
[Google configuration instructions](docs/configuration.md#google-sign-in).

Use **Chats** to sign in and open a conversation using the recipient’s
exact display name, or enter one display name per line for a group. Open
**Account** to edit your display name or sign out. Signing in again in
another tab closes the previous account view. If sign-out fails, choose
**Retry sign out** when online to finish revoking the session. If
a name matches multiple accounts, ask the recipient for a more specific
name. Use **Guest rooms** to create a temporary room or join with an
eight-character code. Configure
`APP_ORIGIN` and `APP_JWT_KEY` for guest-only use. The host can copy a
shareable room link from the open room. Guests can open the link and select
**Join room**. The room shows the remaining time for every participant.
Use **Theme** to follow your system setting or choose light or dark for
Chats. Guest rooms always use the violet theme. On phones, **Conversations**
opens the chat list.

## Persistent chat

Authenticated users can create a direct chat with `POST /chats` using
`type: "direct"` and `participantName`. `GET /chats` lists the caller’s
chats and supplies the display names of their members. `GET /chats/:id/messages` returns newest-first
history with an optional `before` message ID and a `limit` up to 100.
When you receive the first message in a new chat, it appears in the
conversation list while the Chats screen is open. Create a group using
`type: "group"`, `name`, and `participantNames`. The group cap is 50
members, including its creator. Only the creator can add members with
`POST /chats/:id/members` and `displayName`. Existing integrations can
still supply `participantId`, `participantIds`, or `userId` to those
endpoints. Member removal continues to use `DELETE /chats/:id/members/:userId`.
Edit your own display name with `PATCH /me` and `displayName`.

Socket.IO clients connect to the `/chat` namespace over WebSocket with
an app access token in the handshake. Send `message:send` with
`chatId`, `clientMsgId`, and `body`. Acknowledgements contain the
persisted server ID. Retry with the same client message ID and body to
retrieve the original acknowledgement. Use `message:resume` with
`chatId` and the last seen server ID as `after` for ascending catch-up.
Merge replay and live events by server ID and order by sequence.
The Redis adapter forwards live events across replicas. If the Redis
connection drops, clients reconnect and recover persistent messages from
MongoDB using the same resume cursor.
Messages may contain up to 2,000 UTF-8 bytes. Use `message:delivered`
or `message:read` with a chat ID and the last delivered or read server ID.
History and resume include current receipt cursors, and the chat list
reports unread counts. Chat members can query per-device online state
with `presence:get` and send `typing:start` or `typing:stop`. An
unresponsive device's presence expires within 30 seconds.

### Edit or delete a message

In a direct chat or group, choose **Edit** on a message you sent, change the
text and choose **Save changes**. The server accepts edits for 15 minutes
from creation. Other members see **Edited**. **Delete** asks for confirmation
and replaces the stored text with **Message deleted** for everyone. You can
delete your own message at any age while still a member, including during a
direct-chat block. Blocks prevent edits. Guest rooms have neither action.

On `/chat`, send `message:edit` with `chatId`, `messageId`, `revision` and
`body`, or `message:delete` with the same identifiers and revision only.
Use revision zero when absent. A success acknowledgement returns `ok` and
`message`. The server emits `message:updated` with the committed message
to current members. Merge by ID and highest revision. A stale write returns
`revision_conflict` and an expired edit returns `edit_expired`. Refresh
history before retrying a conflicting edit. Murmur preserves your correction
and asks you to review the latest text before resubmitting. Deletion is final.

Changes preserve message order, creation time, read positions and report
references. Deleted messages no longer contribute to unread totals. Resume
only returns later sequences, so reconnecting clients also refresh the
history pages already displayed. A browser that was offline may show older
text until it synchronizes. An open chat also checks for missed revisions
every ten seconds and on window focus. The client uses the history
`mutationCount` to detect changes outside the new-message cursor.

### Block and report

Open **People** in a direct chat to block or unblock the other account.
While either block is active, neither participant can send, edit, see
presence or typing, or exchange delivery and read receipts in that chat.
The chat’s history stays readable, and shared groups keep their normal
membership rules. Each account can only remove its own block.

Select **Report conversation** under **People** or **Report message**
on an incoming message. A report records a reason and, when selected, a
reference to that message. Owners review reports in Atlas Data Explorer
under the application database’s `reports` collection.

## Temporary guest rooms

Set `APP_ORIGIN` and `APP_JWT_KEY` to enable rooms without Google setup.
See the [runtime configuration](docs/configuration.md#guest-rooms).

Use `POST /rooms` to create a room and `POST /rooms/:code/join` to join
by code. Both accept an empty request body and return a room-bound
`guestToken`. Send that token as a bearer credential when reclaiming a
seat. Connect to the `/room` Socket.IO namespace with the token in
handshake auth and call `room:join` with `roomCode` to load recent history.
If history times out on a connected socket, Murmur retries three times,
then offers **Retry join**. At the last confirmed deadline the transcript
and draft disappear even offline. A reconnect can recover an extended
room only if the server still accepts the seat.

Rooms accept up to five participants, including the host. Guests see
readable names that are unique in the room and stay with their seats when
they reconnect. The host can send `room:lock` with `locked`, `room:remove` with `guestId`,
`room:extend` with `seconds`, or `room:end`. Each event includes
`roomCode`. A host who explicitly leaves while others stay does not
transfer the role. A disconnected participant can reclaim an existing
seat for up to 30 seconds. `room:leave` releases the seat immediately.

Send `message:send` with `roomCode`, `clientMsgId`, and `body`.
Messages are limited to 2,000 UTF-8 bytes. Redis retains the most recent
200 messages. Retrying with the same ID and body returns the original
acknowledgement while that message is in history. Closure or expiry
deletes the room, history, and guest identities. Guests need no account.
The app reports closure through `room:closed`. The `typing:start` and
`typing:stop` events notify the other room participants.

## Architecture

```mermaid
flowchart LR
    Browser["React browser"] -->|"HTTP and WebSocket"| Nginx["Nginx"]
    Nginx -->|"Proxies to one of three replicas"| API["Express and Socket.IO"]
    API -->|"Account and chat data"| Mongo["MongoDB or MongoDB Atlas"]
    API -->|"Fanout, quotas and temporary rooms"| Redis["Private Redis"]
```

## Measured results

| Check                     | Observed result                                                                                                                                                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local connection capacity | 5,000 authenticated WebSockets held for 65 seconds with zero socket errors. The three replicas held 1,667, 1,666 and 1,667 sockets.                                                                                                            |
| Local message delivery    | 256 of 256 sends matched at 32 sockets. Receiver p95 was 217.25 ms and p99 was 234 ms, with zero pair errors.                                                                                                                                  |
| Local recovery            | API loss recovered through replay in 4.56 s. Redis recovered in 1.55 s after restart, and MongoDB recovered in 0.77 s after unpause. Five stored message IDs matched the observed deliveries. The temporary room closed after Redis restarted. |
| Mumbai guest demo         | Public HTTPS and two-browser guest messaging over WSS passed. The signed deployment took 3 min 17 s and the GitHub-triggered rollback took 42 s. Forced readiness and WebSocket failures each restored the verified images in about 20 s.      |
| Mumbai hosted app | Signed deployment of `059d9ef` took 3 min 41 s. HTTPS, desktop and mobile guest WSS, and live first-message delivery passed. The owner verified real Google sign-in. [Release evidence](https://github.com/STORM533/messaging-app/actions/runs/48089634254) |

The capacity run used a private benchmark overlay with its own Nginx and
per-IP limits. It measured connected sockets without a concurrent
message-delivery workload. The 32-socket rehearsal used the default limits,
and its local p95 exceeded the under-100-ms delivery target. The short tests
leave production concurrency, sustained latency, and long-term availability
unmeasured. The AWS demonstration used a temporary guest-only host and was
removed after verification.

[Guest-room demo (15 seconds)](docs/media/messaging-demo.webm) ·
[Load environment and commands](infra/load/README.md) ·
[Mumbai deploy](https://github.com/STORM533/messaging-app/actions/runs/47940074601) ·
[Mumbai rollback](https://github.com/STORM533/messaging-app/actions/runs/47941542359)

## Monitor the local stack

The optional monitoring overlay collects metrics from all three replicas and
provides a Grafana dashboard. Add the [local logging overlay](docs/monitoring.md#private-request-logs-on-local-linux-docker) for private Loki and Alloy request tracing. See the [monitoring guide](docs/monitoring.md)
for startup, metric definitions, and alert settings.

The [security guide](docs/security.md) documents the architecture, trust
boundaries, and STRIDE threat model. Operators can use the
[datastore recovery guide](docs/recovery.md) to rehearse a MongoDB restore
or recover from a Redis restart.

The [AWS runbook](infra/aws/demo-host.md) covers the Atlas-backed host, stable
IPv4, certificate delivery, private Redis, and cleanup. The [monitoring guide](docs/monitoring.md#inspect-an-aws-host-over-session-manager)
covers private dashboards for the hosted app.

## Repository layout

| Path | Responsibility |
| --- | --- |
| `apps/api/src/modules/auth` | Google sign-in, app sessions, and account data |
| `apps/api/src/modules/conversations` | Direct and group membership, message history, receipts, and moderation |
| `apps/api/src/modules/rooms` | Guest seats, room lifetime, and live room messages |
| `apps/api/src/infrastructure` | MongoDB, Redis, Socket.IO, and shared rate limits |
| `apps/api/src/middleware` | HTTP logging and error responses |
| `apps/api/tests` | Unit, integration, and browser suites |
| `apps/web/src/account` | Sign-in and account views and browser session handling |
| `apps/web/src/chats` | Inbox, conversation, membership, and moderation views |
| `apps/web/src/rooms` | Room entry, the live guest room, and host controls |
| `apps/web/src/messaging` | Shared message timeline, composer, and realtime helpers |
| `apps/web/tests` | React component tests |
| `infra` | Compose overlays, proxy, dashboards, and AWS operations |
| `docs` | Configuration, security, and recovery guides |

## Develop and verify

Use Node.js `24.22.1` (see `.nvmrc`) and npm `12.2.1`. The repository
uses npm workspaces for `apps/api`, `apps/web` and `packages/shared-types`.

```sh
npm ci --ignore-scripts
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
```

Run `npm run dev:web` to start Vite. For custom Vite arguments, run
`npm run dev --workspace @messaging-app/web -- --port 5174 --strictPort`.
For an API development process outside Compose, start local datastores
and supply the [API environment](docs/configuration.md) before running
`npm run dev:api`.

Run `npm run test:watch --workspace @messaging-app/api` and
`npm run test:watch --workspace @messaging-app/web` in separate terminals
to watch both suites. `npm run test:coverage` generates coverage reports.
CI requires at least 80% line coverage in core auth, validation, message,
room, and limiter code. It runs the API suite with MongoDB and Redis. See the [API test guide](apps/api/tests/README.md) and
[web test guide](apps/web/tests/README.md).

To run the two browser tests, install Chromium, build the app, and point
the test command at a disposable MongoDB replica set and Redis:

```sh
npm exec -- playwright install chromium
npm run build
TEST_CHAT_MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true' \
TEST_OIDC_REDIS_URL=redis://127.0.0.1:6379 npm run test:e2e
```

Playwright starts a test server on loopback port 18085. Set
`PLAYWRIGHT_PORT` to select a different port. The browser tests use a
simulated Google issuer and create their own signing keys.

The [load rehearsal](infra/load/README.md) records concurrent Socket.IO
connections and end-to-end message delivery latency on a disposable
stack.
