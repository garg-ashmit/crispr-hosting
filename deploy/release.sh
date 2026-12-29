#!/usr/bin/env bash
# Releases one version, and keeps the old one when the new one does not start:  deploy/release.sh <new_tag> <previous_tag|none>
#   - applies everything in deploy/ with the image of that commit; running it again changes nothing
#   - exits 0 ONLY when the new version runs and answers /readyz the way the core reaches it
#   - the agent goes back by calling it with the previous tag, so migrations must be backward compatible (add first, remove later)
# A version that does not start never replaces the running one.
. "$(dirname "$0")/lib.sh"
NEW="${1:?usage: release.sh <new_tag> <previous_tag|none>}"
[[ "$NEW" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || { echo "release: invalid tag" >&2; exit 2; }
if [ -n "$(find "$HERE/.." "$HERE" "$HERE/release.sh" -maxdepth 0 \( ! -user root -o -perm /022 \) -print -quit)" ]; then
  echo "release: $HERE must belong to root and be writable by root only, because it runs as root" >&2; exit 2
fi
[ -f "$DIR/settings.env" ] && [ -f "$DIR/secrets/secrets.json" ] || { echo "release: make $DIR/settings.env and run deploy/make-secrets.sh first (RUNBOOK.txt)" >&2; exit 2; }
IMAGE="$(value IMAGE_REPO):$NEW"
log() { echo "release[$NEW]: $*"; }

podman image exists "$IMAGE" || { log "pulling"; podman pull -q "$IMAGE" >/dev/null; }
podman save -q "$IMAGE" | k3s ctr -n k8s.io images import - >/dev/null
log "image $(podman image inspect --format '{{.Digest}}' "$IMAGE")"
"$HERE/apply.sh" "$IMAGE" "$DIR"
if ! rollout hosting-system/hosting-backend 270s; then
  echo "release[$NEW]: does not start. Its last lines:" >&2
  POD=$(kubectl get pods -n hosting-system -l app.kubernetes.io/name=hosting-backend --sort-by=.metadata.creationTimestamp -o name | tail -1)
  kubectl logs -n hosting-system "$POD" --all-containers --tail=5 >&2 || true
  exit 1
fi
URL="https://$(node_ip):30443/readyz"
for _ in $(seq 30); do
  if curl -fsS -m 5 --cacert "$DIR/tls/tls.crt" "$URL" >/dev/null 2>&1; then log "ready"; exit 0; fi
  sleep 2
done
echo "release[$NEW]: $URL does not answer" >&2
exit 1
