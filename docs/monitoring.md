# Local monitoring

Start the application with the monitoring overlay:

```sh
docker compose -f compose.yaml -f compose.monitoring.yaml up --build -d
```

Open [Grafana](http://localhost:3001) and select **Messaging App**. Set
`MESSAGING_GRAFANA_PORT` to change its loopback port. Grafana uses an
anonymous Viewer for the local demo. Prometheus discovers all three API
replicas through Compose DNS and scrapes their private `/metrics` endpoints.
The overlay keeps its metrics data in temporary storage for up to 24 hours.

| Metric | What it measures |
| --- | --- |
| WebSocket connections | Active Engine.IO transports per replica. |
| Messages by mode | New writes to persistent chat or guest-room history. |
| Broadcast submission latency | Time from just before storage until Socket.IO returns from submitting the broadcast. End-to-end delivery is measured in the load test. |
| HTTP duration and errors | Application responses grouped by route template, method, and status. |
| Active rooms | Count of current guest rooms in Redis. The dashboard uses the maximum across replicas because they share the datastore. |
| Rate-limit and auth failures | Rejections grouped by quota scope or authentication failure category. |
| Datastore health | Independent MongoDB and Redis probes per replica. |

The Prometheus rules evaluate socket drops, message inactivity, slow
broadcasts, HTTP 5xx, datastore outages, and spikes in auth and rate-limit
rejections. The demo window defaults to weekdays 09:00–17:00 UTC.
Edit its expression in
[`rules.yml`](../infra/monitoring/prometheus/rules.yml) before starting
a demo at a different time. View rule state in Grafana.

Application HTTP logs include a request ID, route template, status, and
duration. Requests with a verified account also include the internal user
ID. Access to these logs belongs to operators.

Stop the stack with:

```sh
docker compose -f compose.yaml -f compose.monitoring.yaml down
```

## Inspect an AWS host over Session Manager

The public Nginx route returns 404 for `/metrics`. An operator can
collect metrics on their workstation over three Systems Manager
port-forwarding sessions. Keep the Prometheus and Grafana listeners on
operator loopback. The EC2 security group needs no additional inbound rule.

From an authorized SSM shell on the EC2 host, find each API slot's
current address on `messaging-app_scrape`. Run this once for each service
label `app`, `app-2`, and `app-3`:

```sh
slot=app
container=$(docker ps -q --filter label=com.docker.compose.project=messaging-app \
  --filter "label=com.docker.compose.service=$slot")
docker inspect --format '{{(index .NetworkSettings.Networks "messaging-app_scrape").IPAddress}}' "$container"
```

On the workstation, confirm the Session Manager plugin is installed and
the operator identity may open the port-forwarding document on that
instance. For the first slot, set `HOST_ID` to the EC2 instance ID and
`APP_IP` to the private container address:

```sh
aws ssm start-session --region ap-south-1 --target "$HOST_ID" \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters "{\"host\":[\"$APP_IP\"],\"portNumber\":[\"3000\"],\"localPortNumber\":[\"19301\"]}"
```

Keep that session open and repeat for the other slots on local ports
19302 and 19303. Point a workstation Prometheus job named
`messaging-api` at the three loopback targets, with `metrics_path` set to
`/metrics`. Use the existing rules and dashboard. Verify three healthy
targets before interpreting the charts. Refresh the slot addresses and
tunnels after a rollout replaces containers. Close the sessions at the
end of the inspection. These workstation containers collect metrics while
the sessions are open. The public host has no Grafana or Prometheus listener.

[Session Manager port forwarding](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-sessions-start.html#sessions-remote-port-forwarding)

## Private request logs on local Linux Docker

Add the logging overlay last. The existing metrics-only overlay remains usable by
itself and by OpsPilot. Production runs without these local log collectors.

```sh
docker compose -f compose.yaml -f compose.monitoring.yaml -f compose.logs.yaml up -d --build
curl -i http://127.0.0.1:8080/health
```

In [Grafana](http://127.0.0.1:3001), open **Messaging API Request Logs** and
paste the returned X-Request-Id into **Request ID**. In Explore, select
**Messaging Logs** and query `{service_name="messaging-api"} | json`.
Filter on `requestId` or the internal `userId` after parsing. Only service and
replica identify streams. The local anonymous viewer can see account IDs, so
use synthetic accounts on a trusted workstation and keep Grafana on loopback.

Docker forwards each API container's stdout to Alloy over RFC 5424 UDP on
127.0.0.1:15140. Set MESSAGING_SYSLOG_PORT to move both ends together. The
collector has no Docker socket. Alloy retains only structured HTTP events with
request ID, optional verified user ID, method, route template, status and
duration. Loki stores them in a local volume with a 24-hour retention policy.
Compaction removes expired data asynchronously. The bounded, non-blocking
transport may lose logs at startup, under load or during outages. Use the
database for durable state.

Run `infra/monitoring/log-shipping/verify.sh` on a disposable Docker host to
test all three replicas, Grafana lookup, private field exclusion and continued
HTTP service during collector failure. Stop the interactive stack with
`docker compose -f compose.yaml -f compose.monitoring.yaml -f compose.logs.yaml down`.
This preserves data volumes.
