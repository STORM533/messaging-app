#!/bin/bash
# Called as root from the CloudFormation launch template after SHA verification.
set -euo pipefail
umask 077
cd /opt/messaging-app
compose_version=$1
compose_checksum=$2
secret_arn=$3
hostname=$4
registry=$5
test "$(id -u)" = 0
test "$(uname -m)" = x86_64
[[ $compose_version =~ ^[1-9][0-9]?\.[0-9]{1,2}\.[0-9]{1,2}$ ]]
[[ $compose_checksum =~ ^[a-f0-9]{64}$ ]]
[[ $registry =~ ^[0-9]{12}\.dkr\.ecr\.us-east-1\.amazonaws\.com$ ]]
dnf install -y docker amazon-ecr-credential-helper amazon-ec2-utils e2fsprogs diffutils
dnf upgrade -y amazon-ssm-agent
systemctl enable --now amazon-ssm-agent
systemctl is-active --quiet messaging-expiry.timer

# On Nitro the kernel's NVMe enumeration order is independent of the EC2 name.
data_disk=
for disk in /dev/nvme*n1; do
  [[ -b $disk ]] || continue
  mapping=$(/sbin/ebsnvme-id -b "$disk" 2>/dev/null) || continue
  if [[ ${mapping#/dev/} == sdf ]]; then
    [[ -z $data_disk ]]
    data_disk=$disk
  fi
done
[[ -b $data_disk ]]
[[ $(blockdev --getsize64 "$data_disk") == 17179869184 ]]
[[ $(lsblk -nr -o NAME "$data_disk" | wc -l) -eq 1 ]]
target=/srv/messaging-data
install -d -m 0755 "$target"
signature=$(wipefs --noheadings --output TYPE "$data_disk" | tr -d '[:space:]')
if [[ -z $signature ]]; then
  # Refuse even an unrecognized filesystem or unpartitioned disk containing data.
  [[ -z $(lsblk -dn -o MOUNTPOINTS "$data_disk" | tr -d '[:space:]') ]]
  cmp --silent --bytes=17179869184 "$data_disk" /dev/zero
  mkfs.ext4 -q -L MSG_DEMO_DATA "$data_disk"
else
  [[ $signature == ext4 && $(blkid -s LABEL -o value "$data_disk") == MSG_DEMO_DATA ]]
fi
uuid=$(blkid -s UUID -o value "$data_disk")
[[ $uuid =~ ^[a-f0-9-]{36}$ ]]
existing=$(findmnt --fstab -rn -M "$target" -o SOURCE || true)
if [[ -z $existing ]]; then
  printf 'UUID=%s %s ext4 defaults,nodev,nosuid,noexec 0 2\n' "$uuid" "$target" >> /etc/fstab
else
  [[ $existing == "UUID=$uuid" ]]
fi
systemctl daemon-reload
if ! mountpoint -q "$target"; then
  [[ -z $(lsblk -dn -o MOUNTPOINTS "$data_disk" | tr -d '[:space:]') ]]
  [[ -z $(find "$target" -mindepth 1 -print -quit) ]]
  mount "$target"
fi
[[ $(findmnt -rn -M "$target" -o UUID) == "$uuid" ]]
install -d -m 0700 -o 999 -g 999 "$target/mongo"

install -d -m 0755 /etc/systemd/system/docker.service.d
cat > /etc/systemd/system/docker.service.d/messaging-data.conf <<'UNIT'
[Unit]
RequiresMountsFor=/srv/messaging-data
[Service]
ExecStartPre=/usr/bin/mountpoint -q /srv/messaging-data
UNIT
systemctl daemon-reload
systemctl enable --now docker

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  "https://github.com/docker/compose/releases/download/v$compose_version/docker-compose-linux-x86_64" \
  -o "$stage/docker-compose"
printf '%s  %s\n' "$compose_checksum" "$stage/docker-compose" | sha256sum --check --status
install -D -m 0755 "$stage/docker-compose" /usr/local/lib/docker/cli-plugins/docker-compose
installed=$(docker compose version --short)
[[ ${installed#v} == "$compose_version" ]]
command -v docker-credential-ecr-login >/dev/null
install -d -m 0700 /root/.docker /etc/messaging-app
test ! -e /root/.docker/config.json
printf '{"credHelpers":{"%s":"ecr-login"}}\n' "$registry" > /root/.docker/config.json

# The secret stays on stdin and in a root-only file. Neither its values nor JSON are logged.
runtime=$(mktemp /etc/messaging-app/.runtime.XXXXXXXX)
trap 'rm -rf -- "$stage"; rm -f -- "$runtime"' EXIT
aws secretsmanager get-secret-value --secret-id "$secret_arn" --version-stage AWSCURRENT \
  --output text --query SecretString --no-cli-pager |
  python3 infra/aws/render-runtime.py "$hostname" > "$runtime"
mv -T "$runtime" /etc/messaging-app/runtime.env

compose=(docker compose -p messaging-app --env-file /etc/messaging-app/runtime.env
  -f compose.yaml -f infra/aws/compose.data.yaml)
"${compose[@]}" up -d --wait --wait-timeout 180 mongo redis
"${compose[@]}" run --rm --no-deps -T mongo-init
for _ in {1..45}; do
  if "${compose[@]}" exec -T mongo mongosh --norc --quiet \
    --eval 'quit(db.hello().isWritablePrimary === true ? 0 : 1)' >/dev/null; then
    exit 0
  fi
  sleep 2
done
echo 'MongoDB primary election timed out' >&2
exit 1
