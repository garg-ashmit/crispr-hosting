#!/usr/bin/env bash
# Local k3d cluster on rootless Podman with everything from deploy/, for test:cluster.
# Without root the kernel lets the cluster load only about 250 network rules ("Message too large" in its log). With more, the network gate stops every new pod. So run the test
# files one by one, or once per start of the laptop:  sudo sysctl -w net.core.wmem_default=4194304      A real server and GitHub's machine do not have this limit.
# Uses about 3 GB of disk. dev/k3d-down.sh removes it all again.
set -euo pipefail
cd "$(dirname "$0")/.."
CLUSTER=crisper-hosting
OUT=$PWD/dev/.secrets

. dev/engine.sh
export KUBECONFIG=$OUT/kubeconfig
mkdir -p "$OUT"
cat > "$OUT/settings.env" <<'SETTINGS'
ENV_NAME=dev
OIDC_ISSUER=http://localhost:18080
APPS_DOMAIN=student-sites.test
CORE_CIDR=192.0.2.1/32
EGRESS_DENY_CIDRS=198.51.100.10/32
BUILDS_ENABLED=1
RUNTIME_CLASS=
ALLOW_NO_SANDBOX=1
BUILD_BUILDKIT_IMAGE=localhost/hosting-buildkit:dev
STORAGE_CLASS=local-path
SETTINGS
deploy/make-secrets.sh --local "$OUT"

# image-gc: on a laptop with a full disk the node would delete the images that exist only here.
if ! k3d cluster list "$CLUSTER" >/dev/null 2>&1; then
  k3d cluster create "$CLUSTER" --servers 1 --agents 0 --wait --timeout 300s \
    --kubeconfig-update-default=false --registry-config "$OUT/secrets/registries.yaml" \
    --k3s-arg '--kubelet-arg=feature-gates=KubeletInUserNamespace=true@server:0' \
    --k3s-arg '--kubelet-arg=pod-max-pids=1024@server:0' \
    --k3s-arg '--secrets-encryption@server:0' \
    --k3s-arg '--kubelet-arg=image-gc-high-threshold=100@server:0' \
    --port '127.0.0.1:8088:80@loadbalancer'
  (umask 077; k3d kubeconfig get "$CLUSTER" > "$KUBECONFIG")
fi

echo k3d > "$OUT/target"
dev/load-image.sh
# k3d has no sandbox runtime and no second disk.
BINDING=../dev/sandbox-binding-warn.yaml STORAGE=no deploy/apply.sh localhost/hosting:dev "$OUT"
dev/backend-env.sh
