#!/usr/bin/env bash
# Keeps every image name in this repository equal to images.conf.
#   dev/images.sh check      fails when a file names an image that is not on the list, or without its digest (CI runs this)
#   dev/images.sh update     fetches the digest of every line of images.conf again (needs skopeo) and writes the names into all files
set -euo pipefail
cd "$(dirname "$0")/.."
# Student images follow their version (images.conf says why). The last two write image names on purpose.
files() { git ls-files -co --exclude-standard | grep -vE '^(src/detector\.js|templates/|test/stacks/|test/unit/detector\.test\.ts|package-lock\.json|images\.conf|dev/images\.sh)' | while read -r f; do [ ! -f "$f" ] || echo "$f"; done; }
# Invented names in examples and tests, and an image that is only looked at (too large on purpose), never run.
EXAMPLES='\b(docker|quay|ghcr)\.io/((name|me|a)/|library/nginx:(latest|1\.29)|pytorch/pytorch:latest)'
list() { grep -v '^#' images.conf; }
case "${1:-}" in
  update)
    while read -r ref; do
      name=${ref%%@*}; digest=$(skopeo inspect --raw "docker://$name" | sha256sum | cut -c1-64)
      [ "${#digest}" = 64 ] && skopeo inspect --raw "docker://${name%:*}@sha256:$digest" >/dev/null
      sed -i "s#^$name\(@.*\)\?\$#$name@sha256:$digest#" images.conf
    done < <(list)
    while read -r ref; do
      name=${ref%%:*}
      files | xargs grep -lF "$name:" | xargs -r sed -i -E "s#${name//./\\.}:[A-Za-z0-9._-]+(@sha256:[0-9a-f]{64})?#$ref#g"
    done < <(list)
    exec "$0" check;;
  check)
    bad=$( { files | xargs grep -nHoE '\b(docker|quay|ghcr)\.io/[a-z0-9./_-]+:[A-Za-z0-9._-]+(@sha256:[0-9a-f]+)?'
             files | grep -E 'ya?ml$|\.sh$|Dockerfile$' | xargs grep -nHE '^ *(FROM|image:|- image:) +[a-z0-9]' | grep -vE '\b(docker|quay|ghcr)\.io/|@IMAGE@' || true; } | grep -vFf <(list) | grep -vE "$EXAMPLES" || true)
    [ -z "$bad" ] || { printf 'Not as in images.conf:\n%s\n' "$bad" >&2; exit 1; }
    echo "ok: every image is fixed by the digest in images.conf";;
  *) echo "usage: dev/images.sh check|update" >&2; exit 2;;
esac
