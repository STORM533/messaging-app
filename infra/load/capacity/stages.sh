# Sourced by run.sh after the private Compose project is ready.
compose exec -T app node --input-type=module - < infra/load/capacity/accounts.mjs > "$scratch/accounts.json"
mapfile -t replicas < <(compose ps -q app)
if (( ${#replicas[@]} != 3 )); then echo "Expected three API replicas" >&2; exit 1; fi
runner="${project}-runner"

headroom() {
  local available
  available=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
  if (( available < 2097152 )); then echo "Stopped with less than 2 GiB available on host" >&2; return 1; fi
}

sample() {
  local replica name counts=() count sum=0
  for replica in "${replicas[@]}"; do
    name=$("${engine[@]}" inspect -f '{{.Name}}' "$replica")
    count=$(compose exec -T nginx wget -T 3 -qO- "http://${name#/}:3000/metrics" | awk '/^ws_connections_active / {print $2}')
    [[ $count =~ ^[0-9]+$ ]] || return 1
    counts+=("${name##*-}=$count")
    sum=$((sum+count))
  done
  echo "stage=$stage active=$sum replicas=${counts[*]}"
  (( sum == stage )) || return 1
  headroom
  local resources
  resources=$("${engine[@]}" stats --no-stream --format '{{.Name}} {{.MemPerc}}' "$runner" "${replicas[@]}" "$(compose ps -q nginx)" "$(compose ps -q redis)" "$(compose ps -q mongo)")
  echo "$resources"
  awk '{if ($2+0 >= 85) {print "Stopped at 85% container memory limit: " $1 > "/dev/stderr"; exit 1}}' <<< "$resources"
}

for stage in "${capacity_stages[@]}"; do
  headroom
  echo "Starting $stage socket stage"
  "${engine[@]}" run --detach --name "$runner" --network "${project}_edge" \
    --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges --read-only \
    --cpus 2 --memory 768m --memory-swap 768m --pids-limit 256 --ulimit nofile=8192:8192 \
    -e STAGE="$stage" -e K6_NO_USAGE_REPORT=true -e GOMEMLIMIT=570MiB \
    -v "$PWD/infra/load/capacity/hold.js:/work/hold.js:ro" -v "$scratch/accounts.json:/work/accounts.json:ro" \
    "$k6_image" run --quiet /work/hold.js >/dev/null
  # Allow initialization, paced admission and a five-second handshake grace period.
  sleep $(( 13 + (stage+79)/80 ))
  for sample_no in 1 2 3; do
    if ! sample; then
      "${engine[@]}" inspect -f 'runner status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$runner" >&2
      "${engine[@]}" logs "$runner" 2>&1 | awk '!/was stopped because the VU iteration was interrupted/' | tail -n 45 >&2
      compose logs --tail 20 nginx >&2
      exit 1
    fi
    if (( sample_no < 3 )); then sleep 17; fi
  done
  result=$(timeout 40 "${engine[@]}" wait "$runner")
  "${engine[@]}" logs "$runner"
  [[ $result == 0 ]] || exit 1
  "${engine[@]}" rm "$runner" >/dev/null
done
