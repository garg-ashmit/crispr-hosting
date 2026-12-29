#!/usr/bin/env bash
# Writes dev/.secrets/backend.env: how the cluster tests reach the local cluster with the backend's own rights.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=$PWD/dev/.secrets
export KUBECONFIG=$OUT/kubeconfig
kubectl rollout status -n hosting-system deploy/hosting-backend --timeout=300s
umask 077
kubectl config view --raw --minify -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d > "$OUT/ca.crt"
{
  echo "KUBECONFIG=$KUBECONFIG"
  echo "KUBE_API_URL=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}' | sed 's/0\.0\.0\.0/127.0.0.1/')"
  echo "KUBE_CA_FILE=$OUT/ca.crt"
  echo "KUBE_TOKEN=$(kubectl -n hosting-system create token hosting-backend --duration=24h)"
  kubectl get configmap -n hosting-system hosting-settings -o json | jq -r '.data | to_entries[] | select(.key | test("^(APPS_DOMAIN|RUNTIME_CLASS|ALLOW_NO_SANDBOX|BUILD_BUILDKIT_IMAGE|STORAGE_CLASS|EGRESS_DENY_CIDRS)$")) | "\(.key)=\(.value)"'
} > "$OUT/backend.env"
echo "Ready. Isolation tests:  dev/test-pg.sh && (set -a; . dev/.secrets/backend.env; npm run test:cluster)"
