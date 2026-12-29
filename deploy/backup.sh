#!/usr/bin/env bash
# Copies everything that cannot be made again into /var/backups/hosting/<time> (root only). Runs every night at 02:30.
#   backup.sh          what exists (rentals, settings of the apps, claims), the backend's database, all student databases. Kept 7 days.
#   backup.sh --full   also the files of the apps (/data) and the built images: before a move. Stops the apps' writes for nobody: quiet hours are better.
# Not in it: passwords and keys of the platform (made new by make-secrets.sh). The student apps' own variables ARE in it: treat the folder as a secret.
. "$(dirname "$0")/lib.sh"
OUT=${BACKUP_DIR:-/var/backups/hosting}; KEEP=7
NAME=$(date -u +%Y%m%dT%H%M%SZ); T="$OUT/.$NAME"
mkdir -p "$OUT"; rm -rf "$OUT"/.2*; mkdir "$T"; trap 'rm -rf "$T"' EXIT

MINE=app.kubernetes.io/managed-by=hosting-backend
kubectl get namespaces -l $MINE -o json > "$T/ns.raw"
kubectl get configmaps -n hosting-system -l $MINE -o json > "$T/claims.raw"
kubectl get secrets,persistentvolumeclaims -A -l $MINE -o json > "$T/parts.raw"
# Keeps what we made and drops what the cluster added.
python3 -I - "$T" <<'PY'
import json, sys, os
t = sys.argv[1]; items = []
for f in ('ns', 'claims', 'parts'):
    p = f'{t}/{f}.raw'
    for o in json.load(open(p))['items']:
        if o['metadata'].get('deletionTimestamp'): continue
        m = o['metadata']
        a = {k: v for k, v in m.get('annotations', {}).items() if k.startswith('crisper.homes/')}
        o['metadata'] = {k: m[k] for k in ('name', 'namespace', 'labels') if k in m} | ({'annotations': a} if a else {})
        o.pop('status', None)
        if o['kind'] == 'Namespace': o.pop('spec', None)
        if o['kind'] == 'PersistentVolumeClaim': o['spec'].pop('volumeName', None)
        items.append(o)
    os.remove(p)
json.dump({'apiVersion': 'v1', 'kind': 'List', 'items': items}, open(f'{t}/rentals.json', 'w'))
PY
dump() { kubectl exec -n "${1%/*}" "deployment/${1#*/}" -- "${@:2}"; }
dump $OWN_DB pg_dump -U postgres -Fc --no-owner hosting > "$T/hosting.dump"
# The administrator's own password belongs to the machine, not to the data.
dump $STUDENT_DB pg_dumpall -U postgres | grep -vE '^(CREATE|ALTER) ROLE postgres[ ;]' | gzip > "$T/students.sql.gz"

if [ "${1:-}" = --full ]; then
  mkdir "$T/data"
  kubectl get pvc -A -l $MINE -o jsonpath='{range .items[*]}{.metadata.namespace} {.metadata.name}{"\n"}{end}' | while read -r ns pvc; do
    if d=$(volume_dir "$ns" "$pvc"); then tar -C "$d" --numeric-owner --xattrs -czf "$T/data/$ns.tar.gz" .; fi
  done
  tar -C "$(volume_dir hosting-registry zot)" --numeric-owner -cf "$T/registry.tar" .
fi
(cd "$T" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
mv "$T" "$OUT/$NAME"; trap - EXIT
# --full copies are removed by hand.
find "$OUT" -mindepth 1 -maxdepth 1 -type d -name '2*' -mtime +$KEEP | while read -r d; do [ -d "$d/data" ] || rm -rf "$d"; done
echo "backup: $OUT/$NAME ($(du -sh "$OUT/$NAME" | cut -f1), $(kubectl get ns -l $MINE -o name | wc -l) apps)"
