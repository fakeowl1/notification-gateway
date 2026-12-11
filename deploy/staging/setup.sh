#!/usr/bin/env bash
set -euo pipefail

readonly APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
readonly STAGING_DIR="$APP_DIR/deploy/staging"
readonly COMPOSE_FILE="$STAGING_DIR/compose.yaml"
readonly ENV_FILE="$STAGING_DIR/.env"
readonly RUNTIME_DIR="$STAGING_DIR/runtime"
readonly UPSTREAM_FILE="$RUNTIME_DIR/nginx-upstream.conf"
readonly DEPLOY_SERVICE="notification-gateway-staging-pull.service"
readonly DEPLOY_TIMER="notification-gateway-staging-pull.timer"
readonly DEPLOY_USER="${STAGING_DEPLOY_USER:-staging-deploy}"

fail() {
  printf 'setup: %s\n' "$*" >&2
  exit 1
}

if [[ "$EUID" -ne 0 ]]; then
  fail "run this script as root, for example: sudo $0"
fi

if [[ ! -f "$COMPOSE_FILE" || ! -f "$STAGING_DIR/deploy.sh" ]]; then
  fail "could not find the staging deployment files under $STAGING_DIR"
fi

for command_name in docker nginx systemctl visudo runuser openssl curl; do
  command -v "$command_name" >/dev/null 2>&1 ||
    fail "required command not found: $command_name"
done
docker compose version >/dev/null 2>&1 ||
  fail "Docker Compose plugin is required"
getent group docker >/dev/null ||
  fail "Docker's 'docker' group is missing; install/configure Docker first"

if [[ ! "$DEPLOY_USER" =~ ^[a-z_][a-z0-9_-]*\$?$ ]]; then
  fail "invalid deployment username: $DEPLOY_USER"
fi
if [[ "$APP_DIR" == *'|'* || "$APP_DIR" == *$'\n'* ]]; then
  fail "repository path contains unsupported characters: $APP_DIR"
fi

if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
  useradd --create-home --home-dir "/home/$DEPLOY_USER" \
    --shell /usr/sbin/nologin "$DEPLOY_USER"
fi
usermod -aG docker "$DEPLOY_USER"

if [[ ! -f "$ENV_FILE" ]]; then
  read -r -p "Staging hostname (without https://): " staging_domain
  if [[ ! "$staging_domain" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ||
    "$staging_domain" == *..* ]]; then
    fail "enter a valid DNS hostname"
  fi

  cat >"$ENV_FILE" <<EOF
STAGING_DOMAIN=$staging_domain
STAGING_IMAGE=ghcr.io/fakeowl1/notification-gateway-staging
POSTGRES_DB=notification_gateway
POSTGRES_USER=notification_gateway
POSTGRES_PASSWORD=$(openssl rand -hex 32)
SERVICE_BEARER_TOKEN=$(openssl rand -hex 32)
EOF
  printf 'Created %s with generated credentials.\n' "$ENV_FILE"
fi

if [[ ! -f "$UPSTREAM_FILE" ]]; then
  install -D -m 0644 "$STAGING_DIR/runtime/nginx-upstream.conf.example" "$UPSTREAM_FILE"
fi

env_value() {
  local key="$1"
  local count
  count="$(grep -c "^${key}=" "$ENV_FILE" || true)"
  [[ "$count" == 1 ]] || fail "$ENV_FILE must contain exactly one ${key}= entry"
  sed -n "s/^${key}=//p" "$ENV_FILE"
}

staging_domain="$(env_value STAGING_DOMAIN)"
staging_image="$(env_value STAGING_IMAGE)"
postgres_db="$(env_value POSTGRES_DB)"
postgres_user="$(env_value POSTGRES_USER)"
postgres_password="$(env_value POSTGRES_PASSWORD)"
service_token="$(env_value SERVICE_BEARER_TOKEN)"

[[ "$staging_domain" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ &&
  "$staging_domain" != *..* ]] || fail "invalid STAGING_DOMAIN in $ENV_FILE"
[[ "$staging_image" =~ ^[a-z0-9][a-z0-9./:_-]*$ ]] ||
  fail "invalid STAGING_IMAGE in $ENV_FILE"
[[ "$postgres_db" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] ||
  fail "invalid POSTGRES_DB in $ENV_FILE"
[[ "$postgres_user" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] ||
  fail "invalid POSTGRES_USER in $ENV_FILE"
[[ "$postgres_password" =~ ^[[:xdigit:]]{32,}$ ]] ||
  fail "POSTGRES_PASSWORD must be at least 32 hexadecimal characters"
[[ "$service_token" =~ ^[[:xdigit:]]{32,}$ ]] ||
  fail "SERVICE_BEARER_TOKEN must be at least 32 hexadecimal characters"

if grep -Ev '^(#.*)?$|^(STAGING_DOMAIN|STAGING_IMAGE|POSTGRES_DB|POSTGRES_USER|POSTGRES_PASSWORD|SERVICE_BEARER_TOKEN)=[A-Za-z0-9./:_-]+$' \
  "$ENV_FILE" | grep -q .; then
  fail "$ENV_FILE contains unsupported or unsafe lines; use simple KEY=value entries"
fi

chown -R "$DEPLOY_USER" "$APP_DIR"
chmod 0600 "$ENV_FILE"

nginx_bin="$(command -v nginx)"
systemctl_bin="$(command -v systemctl)"
sudoers_file="/etc/sudoers.d/notification-gateway-staging"
sudoers_tmp="$(mktemp)"
trap 'rm -f "$sudoers_tmp"' EXIT
printf '%s ALL=(root) NOPASSWD: %s -t, %s reload nginx\n' \
  "$DEPLOY_USER" "$nginx_bin" "$systemctl_bin" >"$sudoers_tmp"
chmod 0440 "$sudoers_tmp"
visudo -cf "$sudoers_tmp" >/dev/null ||
  fail "generated sudoers entry did not pass validation"
install -o root -g root -m 0440 "$sudoers_tmp" "$sudoers_file"
rm -f "$sudoers_tmp"
trap - EXIT

nginx -t
if ! nginx -T 2>&1 | grep -Fq "include $UPSTREAM_FILE;"; then
  fail "add 'include $UPSTREAM_FILE;' inside the HTTPS location / block, then rerun"
fi
if ! curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  --connect-timeout 5 --max-time 15 \
  --resolve "$staging_domain:443:127.0.0.1" "https://$staging_domain/" \
  >/dev/null; then
  fail "HTTPS for $staging_domain is not ready in Nginx; configure its TLS virtual host first"
fi

run_as_deploy_user() {
  runuser -u "$DEPLOY_USER" -- "$@"
}

run_as_deploy_user docker compose --env-file "$ENV_FILE" \
  -f "$COMPOSE_FILE" config --quiet
if ! run_as_deploy_user docker pull "$staging_image:latest"; then
  printf 'Could not pull %s:latest; it may be private or temporarily unavailable.\n' \
    "$staging_image" >&2
  read -r -p "GHCR username (leave blank to stop and retry later): " ghcr_user
  [[ -n "$ghcr_user" ]] || fail "image pull failed"
  [[ "$ghcr_user" =~ ^[A-Za-z0-9-]+$ ]] || fail "invalid GHCR username"
  read -r -s -p "GHCR token with read:packages: " ghcr_token
  printf '\n' >&2
  [[ -n "$ghcr_token" ]] || fail "empty GHCR token"
  printf '%s' "$ghcr_token" |
    run_as_deploy_user docker login ghcr.io --username "$ghcr_user" --password-stdin
  unset ghcr_token
  run_as_deploy_user docker pull "$staging_image:latest" ||
    fail "image pull failed after GHCR login; check package access and network"
fi

service_tmp="$(mktemp)"
sed \
  -e "s|^User=staging-deploy$|User=$DEPLOY_USER|" \
  -e "s|/opt/notification-gateway|$APP_DIR|g" \
  "$STAGING_DIR/systemd/$DEPLOY_SERVICE" >"$service_tmp"
install -o root -g root -m 0644 "$service_tmp" "/etc/systemd/system/$DEPLOY_SERVICE"
rm -f "$service_tmp"
install -o root -g root -m 0644 \
  "$STAGING_DIR/systemd/$DEPLOY_TIMER" "/etc/systemd/system/$DEPLOY_TIMER"

run_as_deploy_user docker compose --env-file "$ENV_FILE" \
  -f "$COMPOSE_FILE" up -d postgres valkey
systemctl daemon-reload

if ! systemctl start "$DEPLOY_SERVICE"; then
  journalctl -u "$DEPLOY_SERVICE" -n 80 --no-pager >&2 || true
  fail "initial staging deployment failed; fix the reported issue and rerun"
fi
systemctl enable --now "$DEPLOY_TIMER"

printf '\nStaging deployment completed.\n'
printf 'Check from outside your home network: https://%s/version\n' "$staging_domain"
printf 'Logs: journalctl -u %s -n 80 --no-pager\n' "$DEPLOY_SERVICE"
