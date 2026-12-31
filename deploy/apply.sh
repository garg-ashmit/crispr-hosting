#!/usr/bin/env bash
# Puts everything in deploy/ into the cluster with one image and one settings file. Safe to repeat. Called by release.sh and dev/deploy.sh.
#   apply.sh <image> <config folder>      the folder holds settings.env, tls/ and secrets/ (deploy/make-secrets.sh)
# BINDING and STORAGE exist for the local k3d cluster, which has no sandbox and no second disk.
set -euo pipefail
cd "$(dirname "$0")"
IMAGE=$1; DIR=$2
value() { sed -n "s/^$1=//p" "$DIR/settings.env" | tail -1; }
DOMAIN=$(value APPS_DOMAIN); CORE=$(value CORE_CIDR); DENY=$(value EGRESS_DENY_CIDRS)
[[ "$DOMAIN" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || { echo "settings.env: APPS_DOMAIN is missing or not a domain" >&2; exit 2; }
[[ "$CORE" =~ ^[0-9.]+/[0-9]+$ ]] || { echo "settings.env: CORE_CIDR must be an IPv4 range" >&2; exit 2; }
[[ "$DENY" =~ ^[0-9.]+/[0-9]+(,[0-9.]+/[0-9]+)*$ ]] || { echo "settings.env: EGRESS_DENY_CIDRS must be IPv4 ranges with commas" >&2; exit 2; }
DENY="\"${DENY//,/\", \"}\""
SUM=$(cat "$DIR/settings.env" "$DIR/tls/tls.crt" cache.yaml | sha256sum | cut -c1-16)
put() { sed -e "s#@IMAGE@#$IMAGE#g" -e "s#@APPS_DOMAIN@#$DOMAIN#g" -e "s#@CORE_CIDR@#$CORE#g" -e "s#@EGRESS_DENY@#$DENY#g" -e "s#@CHECKSUM@#$SUM#g" "$1" | kubectl apply -f - >/dev/null; echo "applied ${1##*/}"; }
certificate() { kubectl create secret tls "$2" -n "$1" --cert="$DIR/tls/$3.crt" --key="$DIR/tls/$3.key" --dry-run=client -o yaml | kubectl apply -f - >/dev/null; }

if [ "${STORAGE:-yes}" = yes ]; then put storage.yaml; fi
for f in rbac.yaml admission-policies.yaml "${BINDING:-sandbox-binding.yaml}" builds.yaml cache.yaml registry.yaml postgres.yaml student-db.yaml; do put "$f"; done
# create, not apply: passwords that exist are never overwritten here (deploy/rotate-secrets.sh changes them).
kubectl get secret -n hosting-system hosting-backend >/dev/null 2>&1 || kubectl create -f "$DIR/secrets/secrets.json" >/dev/null
certificate hosting-system hosting-tls tls
certificate kube-system student-sites sites
# Traefik installs its own object types a moment after the first start of k3s.
for _ in $(seq 90); do kubectl get crd tlsstores.traefik.io >/dev/null 2>&1 && break; sleep 2; done
put traefik.yaml
# k3s changes Traefik in the background; the release is finished only when that is done.
traefik_new() {
  [[ "$(kubectl get deployment -n kube-system traefik -o jsonpath='{.spec.template.spec.containers[*].name} {.spec.template.spec.containers[*].args}' 2>/dev/null)" == *connections*kubernetesingress.allowEmptyServices=false* ]]
}
for _ in $(seq 90); do traefik_new && break; sleep 2; done
traefik_new || { echo "Traefik did not take its new settings" >&2; exit 1; }
kubectl rollout status -n kube-system deployment/traefik --timeout=180s >/dev/null
grep -E '^[A-Z0-9_]+=' "$DIR/settings.env" | grep -vE '^(IMAGE_REPO|CORE_CIDR)=' | kubectl create configmap hosting-settings -n hosting-system --from-env-file=/dev/stdin --dry-run=client -o yaml | kubectl apply -f - >/dev/null
for d in hosting-system/hosting-postgres hosting-databases/student-postgres hosting-registry/zot hosting-cache/cache; do kubectl rollout status -n "${d%/*}" "deployment/${d#*/}" --timeout=300s >/dev/null; echo "ready ${d#*/}"; done
put backend.yaml
