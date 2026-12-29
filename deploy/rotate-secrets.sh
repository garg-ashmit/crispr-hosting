#!/usr/bin/env bash
# New passwords for everything this machine makes itself: both database servers, the registry and its three logins. About a minute without the API and
# without student databases; running sites stay up. Not touched: certificates (RUNBOOK.txt), AMQP_URL and S3 keys (set-secret.sh), the students' own database passwords.
. "$(dirname "$0")/lib.sh"
IMAGE=$(kubectl get deployment -n hosting-system hosting-backend -o jsonpath='{.spec.template.spec.containers[0].image}')
OLD="$DIR/secrets.old"; rm -rf "$OLD"; cp -a "$DIR/secrets" "$OLD"
rm "$DIR/secrets/secrets.json" "$DIR/secrets/registries.yaml"
"$HERE/make-secrets.sh" "${IMAGE##*:}"
# Merge, not replace: keeps AMQP_URL and the S3 keys, which are not in the file.
python3 -Ic 'import json,sys
for o in json.load(open(sys.argv[1]))["items"]: print(o["metadata"]["namespace"], o["metadata"]["name"], json.dumps({"stringData": o["stringData"]}), sep="\t")' "$DIR/secrets/secrets.json" | while IFS=$'\t' read -r ns name patch; do
  kubectl patch secret -n "$ns" "$name" --type=merge --patch-file /dev/stdin <<<"$patch" >/dev/null
done
for d in $OWN_DB $STUDENT_DB hosting-registry/zot; do kubectl rollout restart -n "${d%/*}" "deployment/${d#*/}" >/dev/null; done
for d in $OWN_DB $STUDENT_DB hosting-registry/zot; do rollout "$d"; done
# Each server sets the new passwords from its own environment, so they appear in no command line.
kubectl exec -n hosting-system deployment/hosting-postgres -- sh -c 'printf "ALTER ROLE postgres PASSWORD '"'%s'"'; ALTER ROLE hosting_app PASSWORD '"'%s'"'; ALTER ROLE hosting_migrate PASSWORD '"'%s'"';" "$POSTGRES_PASSWORD" "$APP_PASSWORD" "$MIGRATE_PASSWORD" | psql -X -q -v ON_ERROR_STOP=1 -U postgres'
kubectl exec -n hosting-databases deployment/student-postgres -- sh -c 'printf "ALTER ROLE postgres PASSWORD '"'%s'"';" "$POSTGRES_PASSWORD" | psql -X -q -v ON_ERROR_STOP=1 -U postgres'
kubectl rollout restart -n hosting-system deployment/hosting-backend >/dev/null; rollout hosting-system/hosting-backend
rm -rf "$OLD"
echo "all passwords are new"
