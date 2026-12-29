#!/usr/bin/env bash
# Makes every password and certificate that does not exist yet. Prints file names only. Safe to run again: nothing is overwritten.
#   make-secrets.sh <commit>         on the machine, as root (uses the image of that commit)
#   make-secrets.sh --local <folder>  for the test cluster on a laptop
set -euo pipefail
if [ "${1:-}" = --local ]; then
  umask 077; DIR=$2; HERE=$(cd "$(dirname "$0")" && pwd)
  generate() { (cd "$HERE/.." && npx tsx src/make-secrets.ts "$DIR/secrets"); }
  value() { sed -n "s/^$1=//p" "$DIR/settings.env" | tail -1; }
  NAMES="DNS:localhost,IP:127.0.0.1"
else
  . "$(dirname "$0")/lib.sh"
  IMAGE="$(value IMAGE_REPO):${1:?usage: make-secrets.sh <commit>}"
  podman image exists "$IMAGE" || podman pull -q "$IMAGE" >/dev/null
  generate() { podman run --rm --network=none --read-only --cap-drop=all --security-opt=no-new-privileges --user 0:0 -v "$DIR/secrets:/out" "$IMAGE" node dist/make-secrets.js /out | sed "s#/out#$DIR/secrets#"; }
  API_HOST=$(value API_HOST); NAMES="DNS:${API_HOST:?settings.env: API_HOST is empty},IP:$(node_ip)"
fi
mkdir -p "$DIR/secrets" "$DIR/tls"
generate
certificate() { # <file> <common name> <names>: self-signed, 2 years
  [ -f "$DIR/tls/$1.crt" ] && return
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 730 -subj "/CN=$2" -addext "subjectAltName=$3" -keyout "$DIR/tls/$1.key" -out "$DIR/tls/$1.crt" 2>"$DIR/tls/error" || { cat "$DIR/tls/error" >&2; rm -f "$DIR/tls/$1".*; exit 1; }
  rm "$DIR/tls/error"
  echo "wrote $DIR/tls/$1.crt"
}
# The API, for rental-service (NODE_EXTRA_CA_CERTS there), and a stand-in for the real certificate of the student sites.
certificate tls "${API_HOST:-localhost}" "$NAMES"
DOMAIN=$(value APPS_DOMAIN)
certificate sites "*.${DOMAIN:?settings.env: APPS_DOMAIN is empty}" "DNS:*.$DOMAIN"

if [ "${1:-}" != --local ] && ! cmp -s "$DIR/secrets/registries.yaml" /etc/rancher/k3s/registries.yaml; then
  install -m600 "$DIR/secrets/registries.yaml" /etc/rancher/k3s/registries.yaml
  systemctl restart k3s
  echo "k3s knows the login for the image registry"
fi
