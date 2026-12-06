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
