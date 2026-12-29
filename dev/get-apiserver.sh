#!/usr/bin/env bash
# Real kube-apiserver and etcd binaries (envtest, about 200 MB) for `npm run test:apiserver`. No root, no containers.
set -euo pipefail
V=v1.35.0
DIR=${ENVTEST_DIR:-$HOME/.cache/crisper-envtest}
[ -x "$DIR/kube-apiserver" ] && { echo "$DIR ready"; exit; }
# From envtest-releases.yaml in kubernetes-sigs/controller-tools. Change it together with V.
SUM=130369c16f076e724d089189afaede960316f5f5dea6cf57be7a4fc6f09c77342893192509790e4056e116e232dff832ed863f5bd55dcb55d38f3ab834828a11
mkdir -p "$DIR"; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
curl -fsSL --retry 6 --retry-all-errors -o "$T/a.tgz" "https://github.com/kubernetes-sigs/controller-tools/releases/download/envtest-$V/envtest-$V-linux-amd64.tar.gz"
echo "$SUM  $T/a.tgz" | sha512sum -c --quiet
tar -xzf "$T/a.tgz" -C "$DIR" --strip-components=2 --no-same-owner
echo "$DIR ready"
