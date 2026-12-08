#!/usr/bin/env bash
# Run the fixture measurements on a private PostgreSQL instance.
set -euo pipefail
cd "$(dirname "$0")/../../server"
image="${PG_IMAGE:-postgres:17.12-bookworm}"
pg="$(docker run --rm -d -p 127.0.0.1::5432 \
  -e POSTGRES_USER=penfii -e POSTGRES_PASSWORD=penfii -e POSTGRES_DB=penfii \
  "$image" -c fsync=off -c synchronous_commit=off -c full_page_writes=off)"
trap 'docker rm -f -v "$pg" >/dev/null' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
address="$(docker port "$pg" 5432/tcp)"
[[ "$address" == 127.0.0.1:* && "$address" != 127.0.0.1:5432 ]]
for ((attempt=0; attempt<60; attempt++)); do
  docker exec "$pg" pg_isready -h 127.0.0.1 -U penfii >/dev/null && break
  sleep 1
done
docker exec "$pg" pg_isready -h 127.0.0.1 -U penfii >/dev/null
export DATABASE_URL="postgres://penfii:penfii@$address/penfii"
export SQLX_OFFLINE=true
cargo test --locked --test integration -- measure_response_sizes --ignored --nocapture
cargo test --locked --test integration -- measure_catalog --ignored --nocapture
