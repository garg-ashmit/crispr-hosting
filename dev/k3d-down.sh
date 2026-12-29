#!/usr/bin/env bash
# Removes the cluster, its data and its generated passwords.
set -euo pipefail
cd "$(dirname "$0")/.."
. dev/engine.sh
k3d cluster delete crisper-hosting
rm -rf dev/.secrets
