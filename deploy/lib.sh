# shellcheck shell=bash disable=SC2034
# Sourced by the scripts that run on the machine itself, as root.
set -euo pipefail
umask 077
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
DIR=${CONFIG_DIR:-/etc/crisper/hosting}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export KUBECONFIG=${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}
value() { sed -n "s/^$1=//p" "$DIR/settings.env" | tail -1; }
# The IPv4 address. A machine with IPv6 has two addresses here.
node_ip() { kubectl get nodes -o jsonpath='{range .items[0].status.addresses[?(@.type=="InternalIP")]}{.address}{"\n"}{end}' | awk '/^[0-9.]+$/ && !n {n = 1; print}'; }
rollout() { kubectl rollout status -n "${1%/*}" "deployment/${1#*/}" --timeout="${2:-300s}" >/dev/null; }
# Runs SQL from standard input as the administrator of a database server.   sql hosting-system/hosting-postgres [psql options]
sql() { local d=$1; shift; kubectl exec -i -n "${d%/*}" "deployment/${d#*/}" -- psql -X -q -v ON_ERROR_STOP=1 -U postgres "$@"; }
OWN_DB=hosting-system/hosting-postgres
STUDENT_DB=hosting-databases/student-postgres
# The folder on the volume disk that belongs to a claim.   volume_dir <namespace> <claim>
volume_dir() {
  local pv p; pv=$(kubectl get pvc -n "$1" "$2" -o jsonpath='{.spec.volumeName}'); [ -n "$pv" ] || return 1
  p=$(kubectl get pv "$pv" -o jsonpath='{.spec.local.path}{.spec.hostPath.path}')
  [[ "$p" == /srv/volumes/?* ]] && [ -d "$p" ] && echo "$p"
}
