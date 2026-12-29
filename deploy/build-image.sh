#!/usr/bin/env bash
# Builds the image on this machine from the unpacked commit. Not needed when the release workflow made a package: release.sh fetches that one.
#   build-image.sh <commit>
. "$(dirname "$0")/lib.sh"
TAG=${1:?usage: build-image.sh <commit>}
podman build -q --network=host -t "$(value IMAGE_REPO):$TAG" "$HERE/.."
