#!/usr/bin/env bash
# The isolation suite against THIS machine, run on it, so its admin login never leaves it. Two throwaway apps are made and removed. About 10 minutes.
#   sudo deploy/test-isolation.sh          CORE_TARGETS="http://a:1 http://b:2" adds addresses that student code must not reach
#   INTERNET_PROBE_HOST=github.com also tests that port 443 works and port 22 does not; this machine itself must reach both
. "$(dirname "$0")/lib.sh"
CORE_TARGETS="${CORE_TARGETS:-} $(value OIDC_JWKS_URI)"; REACHED=""
for u in $CORE_TARGETS; do
  # An address that this machine cannot reach either would prove nothing.
  if curl -sk -m 5 -o /dev/null "$u"; then REACHED="$REACHED,$u"; else echo "not tested, because this machine does not reach it either: $u"; fi
done
# The image of the service leaves the tests out (.dockerignore); this one needs them.
I=$(mktemp); echo node_modules > "$I"
podman build -q --network=host --ignorefile "$I" -t localhost/hosting-tests -f - "$HERE/.." >/dev/null <<'IMAGE'
FROM docker.io/library/node:22.22.0-alpine3.22@sha256:7aa86fa052f6e4b101557ccb56717cb4311be1334381f526fe013418fe157384
RUN apk add --no-cache curl
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
IMAGE
E=$(mktemp); trap 'rm -f "$E" "$I"; podman rm -f hosting-test-pg >/dev/null 2>&1; podman rmi localhost/hosting-tests >/dev/null 2>&1' EXIT
podman run -d --rm --name hosting-test-pg --network=host --tmpfs /var/lib/postgresql/data --memory 512m -e POSTGRES_PASSWORD=test docker.io/library/postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 -c fsync=off -c port=54338 -c listen_addresses=127.0.0.1 >/dev/null
for _ in $(seq 60); do podman exec hosting-test-pg pg_isready -q -h 127.0.0.1 -p 54338 -U postgres && break; sleep 1; done
{
  echo "KUBE_API_URL=https://127.0.0.1:6443"; echo "KUBE_CA_FILE=/var/lib/rancher/k3s/server/tls/server-ca.crt"; echo "KUBECONFIG=/etc/rancher/k3s/k3s.yaml"
  echo "KUBE_TOKEN=$(kubectl -n hosting-system create token hosting-backend --duration=1h)"
  echo "INGRESS_URL=http://127.0.0.1/"; echo "CORE_TARGETS=${REACHED#,}"; echo "INTERNET_PROBE_HOST=${INTERNET_PROBE_HOST:-}"
  for n in APPS_DOMAIN RUNTIME_CLASS STORAGE_CLASS EGRESS_DENY_CIDRS; do echo "$n=$(value $n)"; done
} > "$E"
podman run --rm --network=host --env-file "$E" -v /usr/local/bin/k3s:/usr/local/bin/kubectl:ro -v /etc/rancher/k3s/k3s.yaml:/etc/rancher/k3s/k3s.yaml:ro \
  -v /var/lib/rancher/k3s/server/tls/server-ca.crt:/var/lib/rancher/k3s/server/tls/server-ca.crt:ro localhost/hosting-tests npx vitest run test/cluster/isolation.test.ts --testTimeout=300000 --hookTimeout=300000
