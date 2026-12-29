#!/usr/bin/env bash
# Sets one secret that this machine cannot make itself. The value is read from the keyboard (hidden) or standard input, never from the command line.
#   set-secret.sh AMQP_URL | S3_ACCESS_KEY | S3_SECRET_KEY          an empty value removes it
. "$(dirname "$0")/lib.sh"
case "${1:-}" in AMQP_URL|S3_ACCESS_KEY|S3_SECRET_KEY) ;; *) echo "usage: set-secret.sh AMQP_URL|S3_ACCESS_KEY|S3_SECRET_KEY" >&2; exit 2;; esac
[ ! -t 0 ] || printf '%s: ' "$1" >&2
IFS= read -rs V || true
T=$(mktemp); trap 'rm -f "$T"' EXIT
printf %s "$V" | NAME=$1 python3 -Ic 'import json,os,sys; v=sys.stdin.read(); print(json.dumps({"stringData":{os.environ["NAME"]:v}} if v else {"data":{os.environ["NAME"]:None}}))' > "$T"
kubectl patch secret -n hosting-system hosting-backend --type=merge --patch-file "$T" >/dev/null
kubectl rollout restart -n hosting-system deployment/hosting-backend >/dev/null
rollout hosting-system/hosting-backend
echo "$1 is set, the backend uses it"
