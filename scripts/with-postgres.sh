#!/usr/bin/env bash
# Starts a throwaway Postgres in Docker, runs a command with PREFBASE_TEST_POSTGRES_URL set, then removes the container.
#
#   scripts/with-postgres.sh bun run --cwd server test
#
# The container listens on a free loopback port that Docker picks, so two runs never collide.
# The script removes the container on every exit path, also after Ctrl-C.
# Run the tests directly, not through `turbo run`: turbo passes only the environment variables it was told about.
set -euo pipefail

# Pinned by tag and digest. Bump both together, after the checks in the project's dependency policy.
IMAGE="postgres:18.6-alpine3.24@sha256:10a5c69a83035ab5239f5620d708520e8b28f5aa1f2b20143e6024532edadfb5"

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi

name="prefbase-test-pg-$$-$RANDOM"
password="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker run -d --name "$name" \
  -e POSTGRES_PASSWORD="$password" -e POSTGRES_DB=prefbase_test \
  -p 127.0.0.1::5432 "$IMAGE" >/dev/null

port="$(docker port "$name" 5432/tcp | head -n 1 | sed 's/.*://')"
if [ -z "$port" ]; then
  echo "with-postgres: Docker gave the container no port" >&2
  exit 1
fi

# The image's first start runs its init on a socket only, then restarts on TCP. Wait for TCP.
ready=""
for _ in $(seq 1 60); do
  if docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres -d prefbase_test >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ -z "$ready" ]; then
  echo "with-postgres: Postgres was not ready after 60 s. Its last log lines:" >&2
  docker logs --tail 30 "$name" >&2 || true
  exit 1
fi

echo "with-postgres: Postgres is ready on 127.0.0.1:$port" >&2
PREFBASE_TEST_POSTGRES_URL="postgres://postgres:$password@127.0.0.1:$port/prefbase_test" "$@"
