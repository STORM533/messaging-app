# Local chat load rehearsal

From the repository root, use one of these commands on a Linux host with Bash, OpenSSL, Docker at `/var/run/docker.sock`, and Compose with `!reset` support.

```sh
infra/load/run.sh baseline
infra/load/run.sh rehearsal
```

Each invocation builds the checked-out source and starts a fresh Compose project with three API replicas, Nginx, a single-member MongoDB replica set, and Redis. The load generator runs in a separate container on the internal edge network. Both networks are internal and Nginx has no published port. The runner ignores application environment settings, uses a new random signing key, and creates synthetic accounts and direct chats with the compiled application stores. Google sign-in is outside the timed path. The fixture file is owner-readable in a temporary directory. On exit the runner removes that file and the project's containers, networks, volume and build tags.

| Profile   | Pairs | Concurrent authenticated sockets | Warmup writes | Measured sends in 16 one-second rounds |
| --------- | ----: | -------------------------------: | ------------: | -------------------------------------: |
| baseline  |     2 |                                4 |             2 |                                     32 |
| rehearsal |    16 |                               32 |            16 |                                    256 |

## What the run measures

Each k6 virtual user holds two WebSockets open to Nginx, authenticates both clients in the Socket.IO `/chat` namespace, answers Engine.IO heartbeats, and completes one warmup exchange. All pairs start measured sends eight seconds after the scenario begins. Each sender sends one message per second to its own direct chat. This produces a synchronized burst each second. The deadline is four seconds after the final one-second round. Both modes use the repository's existing edge and application quotas.

Latency starts on the sender immediately before writing `message:send`. The sender observes the application's persisted `message:ack`. A different authenticated user's socket observes `message:new`. One k6 clock timestamps both observations. The script matches the client-generated ID and MongoDB message ID, then records separate ack and receiver percentiles. A missing observation fails the run even when all completed pairs have low latency. k6 counters cover setup and measurement together when computing their default per-second rates. Use the measured send count and 16 rounds to report the offered rate.

A successful run requires every pair to warm up, every planned send to match both observations, zero pair errors, and the exact expected collection size after the sockets close. The workload covers direct chat; guest rooms, reconnects, retries and hot group conversations have different traffic patterns.

## Capacity limits

The default Nginx worker has 256 connections shared by inbound and upstream sockets. Its per-IP cap is 64 connections and its request limit is 30/s with a burst of 60. The application allows 480 points/IP, 180/user and 120/socket per 60 seconds. The 16-pair rehearsal consumes 32 connection attempts and 272 sends from the same source IP. Each API replica has a one-CPU, 256 MiB limit. MongoDB has one CPU and 1 GiB, Redis has half a CPU and 256 MiB, and Nginx has half a CPU and 128 MiB. This workload establishes a measured operating point. A 5,000-connection capacity claim requires its own environment, connection budget, staged ramp and sustained evidence.

The provisional generator uses the Grafana k6 1.6.1 multi-platform image pinned by its registry digest. [Grafana k6 release](https://github.com/grafana/k6/releases/tag/v1.6.1) · [WebSocket API](https://grafana.com/docs/k6/latest/javascript-api/k6-websockets/websocket/)

## Observed local run

On December 7, 2026 the two commands above ran against application revision `c899022002cc1052778a2b3ec9247a61b9ab440a` on one Linux/amd64 WSL2 Docker host with 8 logical CPUs and 7.65 GiB available to Docker. Compose 5.8.1 used the source Dockerfile, and the generator reported k6 1.6.1, commit `2ac2bb560e-dirty`. The load generator shared the host with the services.

| Profile   | Matched / planned | Pair errors | Stored including warmup | Sender ack p95 / p99 | Receiver delivery p95 / p99 |
| --------- | ----------------: | ----------: | ----------------------: | -------------------: | --------------------------: |
| baseline  |           32 / 32 |           0 |                      34 |        27.45 / 28 ms |            34.45 / 35.69 ms |
| rehearsal |         256 / 256 |           0 |                     272 |       190.5 / 225 ms |             217.25 / 234 ms |

During the rehearsal a single sample of `ws_connections_active` from each API replica returned 11, 10 and 11 active connections. The generator completed 16 one-second rounds at an offered 16 messages/s. The short run and small baseline sample limit tail estimates. At the higher load receiver p95 rose to 217.25 ms. Neither run isolates which service contributed the added time.

## Staged connection capacity

Run all four stages on a disposable local host, or select one of the
supported stage sizes for a focused rerun.

```sh
infra/load/run.sh capacity
infra/load/run.sh capacity 5000
```

The phases use 250, 1,000, 2,500 and 5,000 individually authenticated
`/chat` sockets. Ten k6 workers open about 80 sockets per second, answer
Engine.IO heartbeats, and keep all sockets connected for a minimum of
65 seconds after the authentication deadline. The shell checks
`ws_connections_active` on all three replicas three times during the
hold. k6 requires exactly the planned number of successful authentications
and retained sockets, and zero early disconnects or transport errors.
The runner stops if Docker drops below 2 GiB of available host memory or
a sampled container reaches 85% of its memory limit.

The capacity-only overlay keeps both Docker networks private. It allows
up to 5,000 edge connections per IP, 150 connection requests per second
with a burst of 100, and 5,500 app IP points. Nginx uses 12,288 worker
connections, a 16,384 file descriptor limit, and 256 MiB. Its CPU limit
remains 0.5. The normal Compose limits and normal message rehearsal retain
their own settings.

On December 8, 2026 IST on the same 8-logical-CPU Linux/amd64 Docker host,
the first staged test held 250, 1,000, and 2,500 sockets at candidate
`4806c93b48b6a9edd70ccff525c3d519efe7d74e`. Its 5,000 stage did not pass.
Nginx peaked at about 69.5% of its 128 MiB budget during the 2,500 stage.
The targeted repeat used the 256 MiB benchmark-only limit at candidate
`dee009280854a3e8b1f7001b919e2286ad74b20e`. It held all 5,000 sockets
for the full gate with zero errors. Each replica sample was
1,667 / 1,666 / 1,667, and Nginx peaked at about 65.5% of its larger
budget during those samples. The process returned success and cleaned
up the test project.

This measures connections under a specific local, isolated configuration.
No messages are sent during the capacity hold. Use the smaller pair
rehearsal above for message delivery latency and error results.
