#!/usr/bin/env bash
# Looks at the RUNNING system, not at the files, and prints OK or every problem it finds.   sudo deploy/check.sh
. "$(dirname "$0")/lib.sh"
BAD=0; bad() { echo "PROBLEM: $*"; BAD=1; }
curl -fsS -m 5 --cacert "$DIR/tls/tls.crt" "https://$(node_ip):30443/readyz" >/dev/null 2>&1 || bad "the API does not answer"
KEYS=$(value OIDC_JWKS_URI); KEYS=${KEYS:-$(value OIDC_ISSUER)/jwks}
curl -fsS -m 5 "$KEYS" 2>/dev/null | python3 -Ic 'import json,sys; sys.exit(not json.load(sys.stdin)["keys"])' 2>/dev/null || bad "no keys of the sign-in at OIDC_JWKS_URI ($KEYS): calls of the core are refused"
for d in hosting-system/hosting-backend $OWN_DB $STUDENT_DB hosting-registry/zot hosting-cache/cache hosting-storage/volumes kube-system/traefik kube-system/coredns; do rollout "$d" 5s 2>/dev/null || bad "$d is not running"; done

# Every process of our own services: not root, no rights, no new rights, a system call filter, limits, read-only.
for ns in hosting-system hosting-databases hosting-registry hosting-cache; do
  for id in $(k3s crictl ps -q --label "io.kubernetes.pod.namespace=$ns"); do
    while IFS=$'\t' read -r k v; do
      case $k in name) N="$ns/$v";; pid) P=$v;; ro) [ "$v" = True ] || bad "$N can write to its image";; mem|cpu) [ "$v" -gt 0 ] || bad "$N has no $k limit";; esac
    done < <(k3s crictl inspect "$id" | python3 -Ic 'import json,sys
o=json.load(sys.stdin); i=o["info"]; r=i["runtimeSpec"]["linux"]["resources"]
print("name",o["status"]["metadata"]["name"],sep="\t"); print("pid",i["pid"],sep="\t"); print("ro",i["runtimeSpec"]["root"].get("readonly",False),sep="\t")
print("mem",r.get("memory",{}).get("limit",0),sep="\t"); print("cpu",max(0,r.get("cpu",{}).get("quota",0)),sep="\t")')
    s() { awk -v k="$1:" '$1==k{print $2}' "/proc/$P/status"; }
    [ "$(s Uid)" != 0 ] || bad "$N runs as root"
    [ "$(s CapEff)$(s CapBnd)" = 00000000000000000000000000000000 ] || bad "$N has capabilities"
    [ "$(s NoNewPrivs)" = 1 ] || bad "$N can gain rights"
    [ "$(s Seccomp)" = 2 ] || bad "$N has no system call filter"
  done
done
# Every student container is in the sandbox.
MINE=app.kubernetes.io/managed-by=hosting-backend
kubectl get pods -A -o json | python3 -Ic 'import json,sys
for p in json.load(sys.stdin)["items"]:
  n=p["metadata"]["namespace"]
  if (n.startswith("rental-") or n=="hosting-builds") and p["spec"].get("runtimeClassName") not in ("gvisor","kata"): print(n, p["metadata"]["name"])' | while read -r p; do echo "PROBLEM: $p runs without the sandbox"; done | { ! grep .; } || BAD=1
xfs_quota -x -c 'state -p' /srv/volumes | grep 'Enforcement: ON' >/dev/null || bad "volume sizes are not enforced"
for d in / /srv/volumes; do u=$(df --output=pcent "$d" | tail -1 | tr -dc 0-9); [ "$u" -lt 85 ] || bad "$d is $u % full"; done
L=$(ls -1d /var/backups/hosting/2* 2>/dev/null | tail -1 || true); [ -n "$L" ] && [ -n "$(find "$L" -maxdepth 0 -mmin -1560)" ] || bad "no backup from the last 26 hours"
for n in tls sites; do openssl x509 -checkend 2592000 -noout -in "$DIR/tls/$n.crt" >/dev/null || bad "the certificate $n.crt ends within 30 days"; done
[ $BAD = 0 ] && echo "OK: $(kubectl get ns -l $MINE -o name | wc -l) apps, $(df -h --output=avail /srv/volumes | tail -1 | tr -d ' ') free for volumes, $(free -m | awk '/^Mem/{print $7}') MiB memory free"
exit $BAD
