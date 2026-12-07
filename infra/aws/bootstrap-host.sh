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
dnf install -y docker amazon-ecr-credential-helper
dnf upgrade -y amazon-ssm-agent
systemctl enable --now amazon-ssm-agent
systemctl is-active --quiet messaging-expiry.timer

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

# Host creation can finish before the operator adds its assigned IPv4 to Atlas.
docker compose --project-directory "$PWD" -p messaging-app -f infra/aws/compose.data.yaml \
  up -d --wait --wait-timeout 180 redis
