#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
if [[ ! -f .env ]]; then
  echo "Missing deploy/staging/.env; copy it from .env.example and configure staging." >&2
  exit 1
fi

set -a
source ./.env
set +a

sha="${1:?Usage: deploy.sh <40-character commit SHA>}"
if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Expected a lowercase 40-character commit SHA." >&2
  exit 1
fi

image="${STAGING_IMAGE:?Set STAGING_IMAGE in deploy/staging/.env}:$sha"
network="notification-gateway-staging"
state_dir="runtime"
active_slot_file="$state_dir/active-slot"
active_sha_file="$state_dir/active-sha"
mkdir -p "$state_dir"

old_slot=""
if [[ -f "$active_slot_file" ]]; then
  old_slot="$(cat "$active_slot_file")"
fi
case "$old_slot" in
  blue) new_slot=green ;;
  green|"") new_slot=blue ;;
  *) echo "Invalid active slot '$old_slot'." >&2; exit 1 ;;
esac
new_service="app-$new_slot"

docker pull "$image"
docker compose up -d --wait postgres valkey
STAGING_TAG="$sha" docker compose --profile "$new_slot" up -d "$new_service"

candidate_id="$(STAGING_TAG="$sha" docker compose --profile "$new_slot" ps -q "$new_service")"
if [[ -z "$candidate_id" ]]; then
  echo "Could not find the new staging container." >&2
  exit 1
fi

healthy=false
for ((attempt = 0; attempt < 600; attempt++)); do
  status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}starting{{end}}' "$candidate_id")"
  if [[ "$status" == healthy ]]; then
    healthy=true
    break
  fi
  if [[ "$status" == unhealthy ]]; then
    break
  fi
  sleep 2
done
if [[ "$healthy" != true ]]; then
  docker logs "$candidate_id" >&2
  echo "Candidate $sha did not become healthy; keeping the active slot unchanged." >&2
  exit 1
fi

run_task() {
  local stage="$1"
  docker run --rm \
    --network "$network" \
    --env "DATABASE_URL=$DATABASE_URL" \
    --entrypoint node \
    "$image" dist/migrate.js "$stage"
}

DATABASE_URL="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB}"
for stage in data seed indexes; do
  if ! run_task "$stage"; then
    STAGING_TAG="$sha" docker compose --profile "$new_slot" stop "$new_service"
    echo "Staging $stage step failed; keeping the active slot unchanged." >&2
    exit 1
  fi
done

write_upstream() {
  local slot="$1"
  if [[ -z "$slot" ]]; then
    printf 'return 503;\n' > runtime/nginx-upstream.conf
  else
    local port
    case "$slot" in
      blue) port=3101 ;;
      green) port=3102 ;;
      *) echo "Invalid upstream slot '$slot'." >&2; return 1 ;;
    esac
    cat > runtime/nginx-upstream.conf <<EOF
proxy_pass http://127.0.0.1:$port;
proxy_http_version 1.1;
proxy_set_header Host \$host;
proxy_set_header X-Real-IP \$remote_addr;
proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto \$scheme;
EOF
  fi
}

reload_nginx() {
  sudo nginx -t
  sudo systemctl reload nginx
}

write_upstream "$new_slot"
reload_nginx

verified=false
for ((attempt = 0; attempt < 30; attempt++)); do
  if curl --silent --show-error --fail \
    --resolve "$STAGING_DOMAIN:443:127.0.0.1" \
    "https://$STAGING_DOMAIN/version" |
    grep --quiet --fixed-strings "\"version\":\"$sha\""; then
    verified=true
    break
  fi
  sleep 2
done

if [[ "$verified" != true ]]; then
  write_upstream "$old_slot"
  reload_nginx
  STAGING_TAG="$sha" docker compose --profile "$new_slot" stop "$new_service"
  echo "The public /version check failed; restored the previous upstream." >&2
  exit 1
fi

printf '%s\n' "$new_slot" > "$active_slot_file"
printf '%s\n' "$sha" > "$active_sha_file"
if [[ -n "$old_slot" ]]; then
  STAGING_TAG="$sha" docker compose --profile "$old_slot" stop "app-$old_slot"
fi

echo "Staging now serves commit $sha from slot $new_slot."
