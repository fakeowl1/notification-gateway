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

image="${STAGING_IMAGE:?Set STAGING_IMAGE in deploy/staging/.env}:latest"
docker pull "$image"
sha="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")"
if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Latest staging image does not contain a valid commit SHA label." >&2
  exit 1
fi

active_sha=""
if [[ -f runtime/active-sha ]]; then
  active_sha="$(cat runtime/active-sha)"
fi
if [[ "$sha" == "$active_sha" ]]; then
  exit 0
fi

exec ./deploy.sh "$sha"
