#!/usr/bin/env bash
# Rebuilds the backend image and puts it into the running local cluster.
set -euo pipefail
cd "$(dirname "$0")/.."
export KUBECONFIG=$PWD/dev/.secrets/kubeconfig
if [ "$(cat dev/.secrets/target)" = vm ]; then
  # The files as they are now, committed or not, released the way the server does it.
  TAG=dev-$(date +%s)
  git ls-files -z -co --exclude-standard | xargs -0 ls -d 2>/dev/null | tar -c --owner=0 --group=0 -T - | dev/vm-ssh.sh 'sudo rm -rf /srv/apps/hosting && sudo mkdir -p /srv/apps/hosting && sudo tar -x --no-same-owner --no-same-permissions -C /srv/apps/hosting'
  dev/vm-ssh.sh "sudo /srv/apps/hosting/deploy/build-image.sh $TAG >/dev/null && sudo /srv/apps/hosting/deploy/release.sh $TAG none"
  exit
fi
. dev/engine.sh
"$E" build -q -t localhost/hosting:dev .
# Local only: under rootless Podman the cluster has just 65536 user ids, and BuildKit's own range (from 100000) lies outside them.
"$E" build -q -t localhost/hosting-buildkit:dev - <<'DOCKERFILE'
FROM docker.io/moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be
USER root
RUN printf 'user:1:999\nuser:1001:64535\n' | tee /etc/subuid > /etc/subgid
USER 1000:1000
DOCKERFILE
"$E" save $SAVE_FLAGS -o dev/.secrets/hosting.tar localhost/hosting:dev localhost/hosting-buildkit:dev
k3d image import -c crisper-hosting dev/.secrets/hosting.tar | tail -1; rm -f dev/.secrets/hosting.tar
if kubectl get deployment -n hosting-system hosting-backend >/dev/null 2>&1; then kubectl rollout restart -n hosting-system deployment/hosting-backend; fi
