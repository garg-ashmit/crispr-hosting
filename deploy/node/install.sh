#!/usr/bin/env bash
# Sets up the machine: k3s with the settings the hosting backend relies on, gVisor as the sandbox for student code, and the disk for volumes.
# Only for the VM "hosting" (or a test VM), as root. Debian 13: that is what the whole suite passed on. Safe to run again.
#   VOLUME_DISK=/dev/<empty second disk> install.sh [extra k3s server arguments]
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
# On kernel 7.0 (Ubuntu 26.04) the AppArmor profile of containerd stops the processes of a container from signalling each other. PostgreSQL then never
# starts, and its half-made data folder stays broken.
if [ "$(uname -r | cut -d. -f1)" -ge 7 ] && [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = Y ] && [ "${ALLOW_KERNEL_7:-}" != 1 ]; then
  echo "Kernel $(uname -r) with AppArmor breaks PostgreSQL in containers. Use Debian 13, or set ALLOW_KERNEL_7=1 after checking that it is fixed." >&2; exit 1
fi
HERE=$(cd "$(dirname "$0")/.." && pwd)
DISK=$(readlink -f "${VOLUME_DISK:?set VOLUME_DISK to the empty second disk, for example /dev/sdb (see: lsblk)}")
K3S=v1.35.5+k3s1
GVISOR=20261226.0
GVISOR_SHA512=931dbcbdd7ec8f9d1da8560add77c9ad96aed98e089d8931d7d058e084aaf77cf2e492bdd156b5e809c9eae29fea231fca26947f013f38540f2023f619997e7b
MAX_PIDS=1024
# Pods on this machine. The default is 110; a sleeping site needs none.
MAX_PODS=250

apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y bzip2 curl openssl podman python3 xfsprogs >/dev/null

# Student data, databases and images live on their own disk, so they can never fill the system. Quotas make every volume keep to its size.
if [ "$(blkid -s LABEL -o value "$DISK")" != volumes ]; then
  [ -b "$DISK" ] && [ -z "$(lsblk -nro FSTYPE,MOUNTPOINTS,TYPE "$DISK" | grep -vE '^ *disk$')" ] || { echo "$DISK is not an empty disk: nothing was changed" >&2; exit 1; }
  mkfs.xfs -q -L volumes "$DISK"
fi
mkdir -p /srv/volumes
grep -q ' /srv/volumes ' /etc/fstab || echo 'LABEL=volumes /srv/volumes xfs prjquota,nodev,nosuid,nofail 0 2' >> /etc/fstab
systemctl daemon-reload
mountpoint -q /srv/volumes || mount /srv/volumes
chmod 711 /srv/volumes
xfs_quota -x -c 'state -p' /srv/volumes | grep 'Enforcement: ON' >/dev/null || { echo "volume quotas are not active" >&2; exit 1; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; cd "$T"
get() { curl -fsSL --retry 6 --retry-all-errors -o "$2" "$1"; }

# gVisor: the runtime, its containerd shim, and helpers that must sit next to it. The checksum is pinned together with the version.
get "https://storage.googleapis.com/gvisor/releases/release/$GVISOR/x86_64/gvisor.tar.bz2" gvisor.tar.bz2
echo "$GVISOR_SHA512  gvisor.tar.bz2" | sha512sum -c --quiet
rm -rf /usr/local/bin/gvisor-bin
tar -xjf gvisor.tar.bz2 -C /usr/local/bin --no-same-owner

# k3s
base=https://github.com/k3s-io/k3s/releases/download/${K3S/+/%2B}
get "$base/k3s" k3s
get "$base/sha256sum-amd64.txt" sums
grep ' k3s$' sums | sha256sum -c --quiet
install -m755 k3s /usr/local/bin/k3s
ln -sf k3s /usr/local/bin/kubectl

install -d -m700 /etc/rancher/k3s
install -d /var/lib/rancher/k3s/agent/etc/containerd
cat > /var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl <<'TOML'
{{ template "base" . }}

[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
TOML

cat > /etc/systemd/system/k3s.service <<UNIT
[Unit]
Description=k3s (student zone)
After=network-online.target
Wants=network-online.target
RequiresMountsFor=/srv/volumes
[Service]
Type=notify
ExecStart=/usr/local/bin/k3s server --secrets-encryption --disable=local-storage --kubelet-arg=pod-max-pids=$MAX_PIDS --kubelet-arg=max-pods=$MAX_PODS --kube-controller-manager-arg=node-cidr-mask-size=23 --kubelet-arg=system-reserved=cpu=500m,memory=1Gi --kubelet-arg=eviction-hard=memory.available<300Mi,nodefs.available<10%%,imagefs.available<10%% $*
KillMode=process
Delegate=yes
LimitNOFILE=1048576
TasksMax=infinity
TimeoutStartSec=0
Restart=always
RestartSec=5s
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now k3s

# A copy of everything that cannot be made again, every night before the copy of the whole VM.
cat > /etc/systemd/system/hosting-backup.service <<UNIT
[Unit]
Description=Backup of the hosting service
[Service]
Type=oneshot
ExecStart=$HERE/backup.sh
Nice=19
IOSchedulingClass=idle
UNIT
cat > /etc/systemd/system/hosting-backup.timer <<'UNIT'
[Unit]
Description=Nightly backup of the hosting service
[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable -q --now hosting-backup.timer
echo "k3s $K3S and gVisor $GVISOR are running"
