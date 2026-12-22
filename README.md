# Murmur

[![Foundation CI](https://github.com/STORM533/messaging-app/actions/workflows/foundation.yml/badge.svg?branch=main)](https://github.com/STORM533/messaging-app/actions/workflows/foundation.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Murmur is a real-time messaging app for conversations you want to keep and rooms you only need for a little while.

**[Open Murmur](https://storm-messaging.duckdns.org)** · [Watch the demo](docs/media/messaging-demo.webm)

## Choose how to chat

| | Chats | Guest rooms |
| --- | --- | --- |
| Access | Sign in with Google | Join by link or eight-character code |
| Participants | Direct messages and groups of up to 50 | Up to 5 people, including the host |
| History | Saved across sessions | Deleted when the room closes or expires |
| Controls | Edit or delete your messages, block users and report abuse | Lock the room, remove guests, extend the timer or end the room |

Guest rooms last 30 minutes by default. Everyone can see the remaining time.

## Run locally

You'll need Git, Docker with Compose, and OpenSSL. The following commands enable guest rooms on a fresh checkout without Google credentials.

```sh
git clone https://github.com/STORM533/messaging-app.git
cd messaging-app
(
  umask 077
  set -C
  printf 'APP_ORIGIN=http://localhost:8080\nAPP_JWT_KEY=%s\n' \
    "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" > .env
)
docker compose up -d --build
```

Open [localhost:8080](http://localhost:8080), select **Guest rooms** and create a room. Open the invite link in a private browser window to try both sides of the conversation.

To enable persistent chats, follow the [Google sign-in guide](docs/configuration.md#google-sign-in). Keep your signing key private and reuse it across restarts. Run `docker compose down` to stop the stack and preserve the MongoDB volume.

## How it works

Nginx serves the React client and routes WebSocket connections to three Node.js API replicas. Socket.IO and Redis deliver messages across replicas. MongoDB stores account conversations so clients can recover missed messages after reconnecting. Guest rooms use expiring Redis data.

## Develop and verify

Use the Node.js version in [`.nvmrc`](.nvmrc) and npm workspaces.

```sh
npm ci --ignore-scripts
npm run lint
npm run typecheck
npm test
npm run build
```

For browser tests, set `TEST_CHAT_MONGODB_URI` and `TEST_OIDC_REDIS_URL` to disposable services. MongoDB must run as a replica set. Install Chromium with `npm exec -- playwright install chromium`, then run `npm run test:e2e`.

[API tests](apps/api/tests/README.md) · [Web tests](apps/web/tests/README.md) · [Configuration](docs/configuration.md) · [Security](docs/security.md) · [Monitoring](docs/monitoring.md) · [Recovery](docs/recovery.md)
