#!/usr/bin/env bash
# Puts a backup into a freshly installed, EMPTY hosting service (RUNBOOK.txt, RESTORE). The backend then builds everything else again by itself.
#   restore.sh <backup folder>
. "$(dirname "$0")/lib.sh"
B=$(realpath "${1:?usage: restore.sh <backup folder>}")
(cd "$B" && sha256sum -c --quiet SHA256SUMS) || { echo "restore: the backup is damaged. Nothing was changed." >&2; exit 1; }
MINE=app.kubernetes.io/managed-by=hosting-backend
[ -z "$(kubectl get namespaces -l $MINE -o name)" ] || { echo "restore: there are apps on this machine already. Nothing was changed." >&2; exit 1; }

kubectl scale -n hosting-system deployment/hosting-backend --replicas=0 >/dev/null
kubectl wait -n hosting-system --for=delete pod -l app.kubernetes.io/name=hosting-backend --timeout=120s >/dev/null 2>&1 || true
echo "restoring the databases"
sql $OWN_DB -d hosting <<<'DROP SCHEMA public CASCADE; CREATE SCHEMA public AUTHORIZATION hosting_migrate; GRANT USAGE ON SCHEMA public TO hosting_app;'
kubectl exec -i -n hosting-system deployment/hosting-postgres -- pg_restore -U postgres -d hosting --no-owner --role=hosting_migrate --exit-on-error -n public < "$B/hosting.dump"
gunzip -c "$B/students.sql.gz" | sql $STUDENT_DB >/dev/null

if [ -f "$B/registry.tar" ]; then
  echo "restoring the images"
  kubectl scale -n hosting-registry deployment/zot --replicas=0 >/dev/null
  kubectl wait -n hosting-registry --for=delete pod -l app.kubernetes.io/name=zot --timeout=120s >/dev/null 2>&1 || true
  tar -C "$(volume_dir hosting-registry zot)" --numeric-owner -xf "$B/registry.tar"
  kubectl scale -n hosting-registry deployment/zot --replicas=1 >/dev/null; rollout hosting-registry/zot
else
  echo "this backup holds no images: every app must be deployed again from its repository"
fi

echo "restoring the apps"
kubectl create -f "$B/rentals.json" >/dev/null
if [ -d "$B/data" ]; then
  NODE=$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')
  for f in "$B"/data/*.tar.gz; do
    [ -f "$f" ] || continue
    ns=$(basename "$f" .tar.gz)
    # Makes the volume now instead of at the first start of the app, so the app never sees it empty.
    kubectl annotate pvc -n "$ns" data "volume.kubernetes.io/selected-node=$NODE" >/dev/null
    kubectl wait -n "$ns" --for=jsonpath='{.status.phase}'=Bound pvc/data --timeout=120s >/dev/null
    tar -C "$(volume_dir "$ns" data)" --numeric-owner --xattrs -xzf "$f"
  done
fi
kubectl scale -n hosting-system deployment/hosting-backend --replicas=1 >/dev/null
rollout hosting-system/hosting-backend
echo "restored $(kubectl get namespaces -l $MINE -o name | wc -l) apps. They start within a minute."
