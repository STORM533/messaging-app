#!/usr/bin/env bash
# Use only a disposable Linux Docker host. Never reuse the operator's project.
set -euo pipefail
cd "$(dirname "$0")/../../.."
export DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GOOGLE_CALLBACK_URL APP_ORIGIN
export MESSAGING_PORT=0 MESSAGING_GRAFANA_PORT=0 MESSAGING_SYSLOG_PORT=15140
export APP_JWT_KEY="$(openssl rand -hex 32)"
project="messaging-logs-$(openssl rand -hex 5)"
stack=(docker compose --env-file /dev/null -p "$project" -f compose.yaml -f compose.monitoring.yaml -f compose.logs.yaml)
trap '"${stack[@]}" down --volumes --rmi local' EXIT
trap '"${stack[@]}" logs --tail=15 alloy loki grafana' ERR
"${stack[@]}" up -d --build --wait --wait-timeout 150
grafana="http://$("${stack[@]}" port grafana 3000)"
api="$grafana/api/datasources/proxy/uid/messaging-loki/loki/api/v1/query_range"
query() {
  curl -fsS --max-time 5 -G "$api" --data-urlencode 'query={service_name="messaging-api"}' --data 'limit=500'
}
for _ in {1..35}; do
  if query >/dev/null 2>&1 && curl -fsS "$grafana/api/dashboards/uid/messaging-logs" >/dev/null; then break; fi
  sleep 2
done
probe() {
  "${stack[@]}" exec -T --index "$1" app node -e '
    fetch("http://127.0.0.1:3000/health?test=private-canary", {
      headers: {Cookie:"session=private-canary", Authorization:"Bearer private-canary"},
      signal: AbortSignal.timeout(3000)
    }).then(r => { if (!r.ok) throw Error("probe failed"); console.log(r.headers.get("x-request-id")) })'
}
query >/dev/null
curl -fsS "$grafana/api/dashboards/uid/messaging-logs" >/dev/null
for i in 1 2 3; do
  id=$(probe "$i")
  [[ "$id" =~ ^[0-9a-f-]{36}$ ]]
  found=false
  for _ in {1..25}; do
    if query | jq -e --arg id "$id" --arg replica "$project-app-$i" '
      [.data.result[] | select(.stream.replica==$replica) | .values[][1] | fromjson | select(.requestId==$id and .route=="/health")] | length == 1' >/dev/null; then
      found=true
      break
    fi
    sleep 1
  done
  "$found" || { echo "Missing request from replica $i"; "${stack[@]}" logs --tail=25 alloy loki; query | jq '[.data.result[].stream]'; exit 1; }
  echo "Found request by ID on replica $i"
done
query | jq -e '(.data.result | length >= 3) and (tostring | contains("private-canary") | not) and
  all(.data.result[].values[][1] | fromjson; .event=="http_request" and
    (keys - ["event","requestId","method","route","status","durationMs","userId"] | length == 0))' >/dev/null
"${stack[@]}" stop alloy loki
for i in 1 2 3; do probe "$i" >/dev/null; done
echo "Log allowlist and API availability during collector outage passed"
