#!/usr/bin/env bash
# Throwaway PostgreSQL for the unit tests: in memory, removed when stopped, no volume left behind.
#   dev/test-pg.sh        start        dev/test-pg.sh stop
set -euo pipefail
E=${CONTAINER_ENGINE:-podman}
if [ "${1:-start}" = stop ]; then "$E" stop -t 1 hosting-test-pg >/dev/null; exit; fi
"$E" container inspect hosting-test-pg >/dev/null 2>&1 || "$E" run -d --rm --name hosting-test-pg --tmpfs /var/lib/postgresql/data --memory 512m \
  -e POSTGRES_PASSWORD=test -p 127.0.0.1:54338:5432 docker.io/library/postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 -c fsync=off >/dev/null
until "$E" exec hosting-test-pg pg_isready -q -h 127.0.0.1 -U postgres; do sleep 0.3; done
echo "ready: TEST_PG_URL=postgres://postgres:test@127.0.0.1:54338/postgres (the default)"
