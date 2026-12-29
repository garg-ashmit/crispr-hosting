#!/usr/bin/env bash
# The bad days, rehearsed in the test VM: lost machine and restore on an empty one, reboot, a broken release, going back, new passwords.
# Needs dev/vm-up.sh and the internet. Destroys the VM and makes a new one on the way.
set -euo pipefail
cd "$(dirname "$0")/.."
D=/srv/apps/hosting/deploy
phase() { (set -a; . dev/.secrets/backend.env; PHASE=$1 npx vitest run test/cluster/rehearsal.test.ts --testTimeout=960000 --hookTimeout=300000); }
say() { printf '\n== %s\n' "$*"; }

say "an app with files, a database, a variable and a built image"; phase before
say "backup, and the machine is gone"
dev/vm-ssh.sh "sudo $D/backup.sh --full >&2 && sudo tar -C /var/backups/hosting -cf - ." > dev/.vm-backup.tar
cp dev/.secrets/rehearsal.json dev/.vm-rehearsal.json
dev/vm-down.sh; dev/vm-up.sh
cp dev/.vm-rehearsal.json dev/.secrets/rehearsal.json
say "restore on the empty machine"
dev/vm-ssh.sh 'sudo mkdir -p /root/from && sudo tar -C /root/from -xf -' < dev/.vm-backup.tar
dev/vm-ssh.sh 'd=$(sudo sh -c "ls -d /root/from/2*" | tail -1); sudo sh -c "cp -a $d /root/bad && echo x >> /root/bad/hosting.dump"; sudo '"$D"'/restore.sh /root/bad && exit 1; sudo '"$D"'/restore.sh "$d"'
phase after
echo "rights for future tables: $(dev/vm-ssh.sh "sudo k3s kubectl exec -n hosting-system deploy/hosting-postgres -- psql -U postgres -d hosting -Atc 'SELECT count(*) FROM pg_default_acl'") (must be 2)" | tee /dev/stderr | grep ': 2 ' >/dev/null

say "reboot"
dev/vm-ssh.sh 'sudo systemctl reboot' || true; sleep 15
for _ in $(seq 60); do dev/vm-ssh.sh true 2>/dev/null && break; sleep 3; done
# ssh answers before Kubernetes does. Wait until it accepts a change (tried, not made), at most 3 minutes.
dev/vm-ssh.sh 'for i in $(seq 60); do
  printf "apiVersion: v1\nkind: Namespace\nmetadata: { name: started }\n" | sudo k3s kubectl apply --dry-run=server -f - >/dev/null 2>&1 && { echo "Kubernetes accepts work after try $i"; exit 0; }
  sleep 3
done; echo "Kubernetes does not start"; exit 1'
phase after
dev/vm-ssh.sh "sudo $D/backup.sh && sudo $D/check.sh"

say "one version replaces another: the API answers all the time"
dev/vm-ssh.sh 'sudo bash -s' <<'VM'
set -euo pipefail
k() { k3s kubectl -n hosting-system "$@"; }
pods() { k get pods -l app.kubernetes.io/name=hosting-backend -o name; }
OLD=$(pods); k rollout restart deployment/hosting-backend >/dev/null
ASKED=0 FAILED=0 GONE=""
# Until the old pod is gone, and 5 seconds more. Every request is a new connection.
for ((END = SECONDS + 180; SECONDS < END; )); do
  for _ in $(seq 20); do ASKED=$((ASKED + 1)); curl -fsSk -m 5 -o /dev/null https://10.0.2.15:30443/readyz || FAILED=$((FAILED + 1)); sleep 0.05; done
  if [ -z "$GONE" ]; then pods | grep -qxF "$OLD" || GONE=$SECONDS; elif ((SECONDS > GONE + 5)); then break; fi
done
echo "$ASKED requests, $FAILED without an answer"
[ -n "$GONE" ] && [ "$FAILED" = 0 ]
VM

say "a release that does not start: the running version stays"
NOW=$(dev/vm-ssh.sh "sudo k3s kubectl get deploy -n hosting-system hosting-backend -o jsonpath='{.spec.template.spec.containers[0].image}'"); TAG=${NOW##*:}
dev/vm-ssh.sh "printf 'FROM $NOW\nCMD [\"node\", \"-e\", \"process.exit(1)\"]\n' | sudo podman build -q -t ${NOW%:*}:broken - >/dev/null; sudo $D/release.sh broken $TAG && exit 1; curl -fsS -k https://10.0.2.15:30443/readyz"
echo; say "back to the version before"; dev/vm-ssh.sh "sudo $D/release.sh $TAG broken"
say "new passwords everywhere"; dev/vm-ssh.sh "sudo $D/rotate-secrets.sh"
phase rebuild
dev/vm-ssh.sh "sudo $D/check.sh"
rm -f dev/.vm-backup.tar dev/.vm-rehearsal.json
say "all passed"
