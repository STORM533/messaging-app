#!/usr/bin/env bash
set -euo pipefail
mode=${1:-baseline}
case $mode in
  baseline) pairs=2 ;;
  rehearsal) pairs=16 ;;
  capacity) ;;
  *) echo "Usage: infra/load/run.sh baseline|rehearsal|capacity [250|1000|2500|5000]" >&2; exit 2 ;;
esac
capacity_stages=(250 1000 2500 5000)
if (( $# > 1 )); then
  if [[ $mode != capacity ]] || (( $# != 2 )); then exit 2; fi
  case $2 in
    250|1000|2500|5000) capacity_stages=("$2") ;;
    *) echo "Select 250, 1000, 2500, or 5000 sockets." >&2; exit 2 ;;
  esac
fi
cd "$(dirname "$0")/../.."
umask 077
scratch=$(mktemp -d)
project="messaging-load-$(openssl rand -hex 8)"
fixture_key=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
engine=(docker --host unix:///var/run/docker.sock)
k6_image=grafana/k6:1.6.1@sha256:a5ad6bc089a08d77c3ec49f3db8c6fa7a148e4073efcac44c675dbaf3568d8e1
overlays=(-f compose.yaml -f infra/load/compose.yaml)
if [[ $mode == capacity ]]; then overlays+=(-f infra/load/capacity/compose.yaml); fi
compose() {
  env -i HOME="$HOME" PATH="$PATH" FIXTURE_KEY="$fixture_key" \
    "${engine[@]}" compose --env-file /dev/null -p "$project" "${overlays[@]}" "$@"
}
cleanup() {
  if [[ $mode == capacity ]]; then "${engine[@]}" rm -f "${project}-runner" >/dev/null 2>&1 || true; fi
  compose down -v --rmi local
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if ! compose up --detach --build --wait --wait-timeout 150; then
  compose logs --tail 30 nginx >&2
  exit 1
fi
if [[ $mode == capacity ]]; then
  # Shares the isolated project's lifecycle and cleanup trap.
  source infra/load/capacity/stages.sh
  exit 0
fi
compose exec -T app node --input-type=module - "$pairs" < infra/load/fixtures.mjs > "$scratch/pairs.json"
"${engine[@]}" run --rm --network "${project}_edge" \
  --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges --read-only \
  -e K6_NO_USAGE_REPORT=true \
  -v "$PWD/infra/load/chat.js:/work/chat.js:ro" -v "$scratch/pairs.json:/work/pairs.json:ro" \
  "$k6_image" \
  run --quiet /work/chat.js
compose exec -T mongo mongosh --quiet --norc messaging_app --eval \
  "const n = db.messages.countDocuments(); print('Persisted messages including warmup: ' + n); quit(n === $pairs * 17 ? 0 : 1)"
