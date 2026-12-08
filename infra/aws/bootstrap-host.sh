#!/bin/bash
# Called as root from the CloudFormation launch template after SHA verification.
set -euo pipefail
umask 077
# The launch script reads only this root-owned file when reporting a failed phase.
phase_file=$6
phase() { printf '%s\n' "$1" > "$phase_file"; }
phase host-checks
cd /opt/messaging-app
compose_version=$1
compose_checksum=$2
secret_arn=$3
hostname=$4
registry=$5
owner_ssh_key=${7:-}
test "$(id -u)" = 0
test "$(uname -m)" = x86_64
[[ $compose_version =~ ^[1-9][0-9]?\.[0-9]{1,2}\.[0-9]{1,2}$ ]]
[[ $compose_checksum =~ ^[a-f0-9]{64}$ ]]
[[ $registry =~ ^[0-9]{12}\.dkr\.ecr\.ap-south-1\.amazonaws\.com$ ]]
phase docker-packages
dnf install -y docker amazon-ecr-credential-helper
phase ssm-package
dnf upgrade -y amazon-ssm-agent
phase ssm-start
systemctl enable --now amazon-ssm-agent
systemctl is-active --quiet amazon-ssm-agent
phase ssh-close
# A socket-activated sshd may stay reachable after stopping just the service.
systemctl mask sshd.socket sshd.service
for unit in sshd.socket sshd.service; do
  if systemctl is-active --quiet "$unit"; then systemctl stop "$unit"; fi
done
ssh_listeners=$(ss -H -ltn 'sport = :22')
[[ -z $ssh_listeners ]]
phase expiry-check
systemctl is-active --quiet messaging-expiry.timer

if [[ -n $owner_ssh_key ]]; then
  phase owner-ssh
  printf '%s\n' "$owner_ssh_key" > /etc/ssh/messaging-owner-authorized-keys
  ssh-keygen -lf /etc/ssh/messaging-owner-authorized-keys >/dev/null
  chmod 0644 /etc/ssh/messaging-owner-authorized-keys
  cat > /etc/ssh/sshd_config.d/00-messaging-owner.conf <<'SSH'
AddressFamily inet
ListenAddress 127.0.0.1
AllowUsers ec2-user
AuthenticationMethods publickey
AuthorizedKeysFile /etc/ssh/messaging-owner-authorized-keys
AuthorizedKeysCommand none
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
DisableForwarding yes
SSH
  ssh-keygen -A
  sshd -t
  effective=$(sshd -T)
  for setting in 'listenaddress 127.0.0.1:22' 'passwordauthentication no' \
    'kbdinteractiveauthentication no' 'permitrootlogin no' 'authenticationmethods publickey' \
    'authorizedkeyscommand none' 'authorizedkeysfile /etc/ssh/messaging-owner-authorized-keys' \
    'allowusers ec2-user' 'disableforwarding yes'; do
    grep -Fxq "$setting" <<< "$effective"
  done
  [[ $(awk '$1 == "listenaddress" { print $2 }' <<< "$effective") == '127.0.0.1:22' ]]
  systemctl unmask sshd.service
  systemctl enable --now sshd.service
  [[ $(ss -H -ltn 'sport = :22' | awk '{print $4}') == '127.0.0.1:22' ]]
fi

phase docker-start
systemctl enable --now docker

phase compose-download
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
curl --fail --silent --show-error --location --proto '=https' --retry 3 \
  "https://github.com/docker/compose/releases/download/v$compose_version/docker-compose-linux-x86_64" \
  -o "$stage/docker-compose"
phase compose-checksum
printf '%s  %s\n' "$compose_checksum" "$stage/docker-compose" | sha256sum --check --status
phase compose-install
install -D -m 0755 "$stage/docker-compose" /usr/local/lib/docker/cli-plugins/docker-compose
phase compose-version
installed=$(docker compose version --short)
[[ ${installed#v} == "$compose_version" ]]
phase ecr-helper
command -v docker-credential-ecr-login >/dev/null
install -d -m 0700 /root/.docker /etc/messaging-app
test ! -e /root/.docker/config.json
printf '{"credHelpers":{"%s":"ecr-login"}}\n' "$registry" > /root/.docker/config.json

# The secret stays on stdin and in a root-only file. Neither its values nor JSON are logged.
phase runtime-stage
runtime=$(mktemp /etc/messaging-app/.runtime.XXXXXXXX)
trap 'rm -rf -- "$stage"; rm -f -- "$runtime"' EXIT
phase runtime-fetch
aws secretsmanager get-secret-value --secret-id "$secret_arn" --version-stage AWSCURRENT \
  --output text --query SecretString --no-cli-pager |
  python3 infra/aws/render-runtime.py "$hostname" > "$runtime" || {
    result=("${PIPESTATUS[@]}")
    if (( result[0] == 0 )); then phase runtime-render; fi
    exit 1
  }
phase runtime-install
mv -T "$runtime" /etc/messaging-app/runtime.env

# Host creation can finish before the operator adds its assigned IPv4 to Atlas.
compose=(docker compose --project-directory "$PWD" -p messaging-app -f infra/aws/compose.data.yaml)
phase redis-pull
"${compose[@]}" pull --policy missing redis
phase redis-health
"${compose[@]}" up --pull never -d --wait --wait-timeout 180 redis
