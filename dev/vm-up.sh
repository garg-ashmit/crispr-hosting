#!/usr/bin/env bash
# A virtual machine set up like the student server: Ivy Bridge CPU without AVX2, k3s and gVisor from deploy/node/install.sh.
# Everything in it is installed by following RUNBOOK.txt, START FROM NOTHING, line by line: a mistake in that text fails here.
# This is where the sandbox and the volume sizes are proven (k3d has neither). Needs KVM and qemu; no root on the laptop. About 10 GB of disk and 6 GB of memory.
# dev/vm-down.sh removes it.
set -euo pipefail
cd "$(dirname "$0")/.."
VM=$PWD/dev/.vm; OUT=$PWD/dev/.secrets
mkdir -p "$VM"
[ -f "$OUT/target" ] && [ "$(cat "$OUT/target")" != vm ] && { echo "a k3d cluster exists: dev/k3d-down.sh first" >&2; exit 1; }
mkdir -p "$OUT"
# Two such machines at once are too much for a laptop.
OTHER=$(pgrep -a qemu-system | grep -vF "$VM/" | cut -c1-90 || true)
[ -z "$OTHER" ] || { echo "another test machine is running, wait until it is off: $OTHER" >&2; exit 1; }

if [ ! -f "$VM/base.qcow2" ]; then
  url=https://cloud.debian.org/images/cloud/trixie/latest
  curl -fL --retry 6 -sS -o "$VM/base.tmp" "$url/debian-13-genericcloud-amd64.qcow2"
  echo "$(curl -fsSL "$url/SHA512SUMS" | awk '$2=="debian-13-genericcloud-amd64.qcow2"{print $1}')  $VM/base.tmp" | sha512sum -c --quiet
  mv "$VM/base.tmp" "$VM/base.qcow2"
fi
if [ ! -f "$VM/disk.qcow2" ]; then
  qemu-img create -q -f qcow2 -b base.qcow2 -F qcow2 "$VM/disk.qcow2" 30G
  qemu-img create -q -f qcow2 "$VM/volumes.qcow2" 40G
  ssh-keygen -q -t ed25519 -N '' -f "$VM/key" <<<y >/dev/null
  printf 'instance-id: hosting\nlocal-hostname: student-vm\n' > "$VM/meta-data"
  printf '#cloud-config\nssh_authorized_keys: ["%s"]\n' "$(cat "$VM/key.pub")" > "$VM/user-data"
  genisoimage -quiet -output "$VM/seed.iso" -volid cidata -joliet -rock "$VM/user-data" "$VM/meta-data"
fi
if ! { [ -f "$VM/pid" ] && kill -0 "$(cat "$VM/pid")" 2>/dev/null; }; then
  # Every port is on 127.0.0.1 only. discard: space freed inside is given back to the laptop.
  qemu-system-x86_64 -enable-kvm -cpu IvyBridge-v2 -smp "${VM_CPUS:-6}" -m "${VM_MEMORY_MIB:-6144}" -display none -daemonize -pidfile "$VM/pid" -serial "file:$VM/console.log" \
    -drive "file=$VM/disk.qcow2,if=virtio,discard=unmap" -drive "file=$VM/volumes.qcow2,if=virtio,discard=unmap" -drive "file=$VM/seed.iso,if=virtio,format=raw,readonly=on" \
    -netdev user,id=n,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:6443-:6443,hostfwd=tcp:127.0.0.1:8088-:80,hostfwd=tcp:127.0.0.1:30443-:30443 -device virtio-net-pci,netdev=n
fi
for _ in $(seq 60); do dev/vm-ssh.sh true 2>/dev/null && break; sleep 2; done
dev/vm-ssh.sh 'cloud-init status --wait >/dev/null; grep -m1 "model name" /proc/cpuinfo; grep -qw avx2 /proc/cpuinfo && echo "AVX2: yes" || echo "AVX2: no"'

echo vm > "$OUT/target"
if ! dev/vm-ssh.sh 'systemctl is-active -q k3s'; then
  COMMIT=$(git rev-parse HEAD)
  git archive "$COMMIT" | dev/vm-ssh.sh 'sudo mkdir -p /srv/apps/hosting && sudo tar -x --no-same-owner --no-same-permissions -C /srv/apps/hosting'
  # Stands in for the sign-in: a key nobody has. It survives the reboot of the rehearsal.
  dev/vm-ssh.sh 'sudo mkdir -p /srv/test-keys && echo "{\"keys\":[{\"kty\":\"oct\",\"kid\":\"none\"}]}" | sudo tee /srv/test-keys/jwks >/dev/null
    printf "[Service]\nExecStart=/usr/bin/python3 -m http.server 18080 --directory /srv/test-keys\nDynamicUser=yes\nRestart=always\n[Install]\nWantedBy=multi-user.target\n" | sudo tee /etc/systemd/system/test-keys.service >/dev/null
    sudo systemctl enable -q --now test-keys'
  dev/runbook.sh 'START FROM NOTHING' "$COMMIT" /dev/vdb student-sites.test http://10.0.2.15:18080/jwks
  # Only now what is different here: the caller (rental-service) is this laptop, seen as 10.0.2.2, and builds are open.
  dev/vm-ssh.sh "sudo sed -i -e 's#^CORE_CIDR=.*#CORE_CIDR=10.0.2.2/32#' -e 's/^BUILDS_ENABLED=.*/BUILDS_ENABLED=1/' /etc/crisper/hosting/settings.env && sudo /srv/apps/hosting/deploy/release.sh $COMMIT none"
fi
(umask 077; dev/vm-ssh.sh 'sudo cat /etc/rancher/k3s/k3s.yaml' > "$OUT/kubeconfig"; dev/vm-ssh.sh 'sudo cat /etc/crisper/hosting/tls/tls.crt' > "$OUT/api.crt")
dev/backend-env.sh
