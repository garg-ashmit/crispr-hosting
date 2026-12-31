#!/usr/bin/env bash
# This repository is public. Fails when something appears that belongs to a real installation: an address, a host, an e-mail address, a path of somebody's computer, a file of notes.
# It lists what is ALLOWED, so that it does not itself tell what is private. Looks at the newest state and at every commit text and author.
set -euo pipefail
cd "$(dirname "$0")/.."
bad=0; found() { [ -z "$2" ] || { printf 'NOT FOR A PUBLIC REPOSITORY: %s\n%s\n' "$1" "$2"; bad=1; }; }
files() { git ls-files -co --exclude-standard | grep -vE '(^|/)package-lock\.json$|\.(png|woff2)$|-OFL\.txt$|^\.github/check-public\.sh$'; }
text() { files | tr '\n' '\0' | xargs -0 grep -nHoE "$@" || true; }

found 'a text file that is not on the list (notes?)' "$(git ls-files -co --exclude-standard | grep -iE '\.(txt|md|pdf|docx?|odt|csv)$' | grep -vE '^(README|SECURITY|CONTRIBUTING|LICENSE)\.md$|(^|/)RUNBOOK\.txt$|(^|/)README\.md$|-OFL\.txt$' || true)"
found 'a file with secrets or data' "$(git ls-files -co --exclude-standard | grep -iE '(^|/)(notes/|\.env|id_[a-z0-9]+$|.*\.(pem|key|amqp|dump|tar|zip)$)' || true)"
# examples (RFC 5737), this machine, the ranges student code may never reach, k3s's own addresses (10.42.* and 10.43.*), qemu's (10.0.2.*), the metadata address, and two arbitrary public ones in tests
found 'an IP address' "$(text '\b[0-9]{1,3}(\.[0-9]{1,3}){3}\b' | grep -vE ':(127\.0\.0\.[01]|0\.0\.0\.0|192\.0\.2\.[0-9]+|198\.51\.100\.[0-9]+|203\.0\.113\.[0-9]+|10\.0\.0\.0|172\.16\.0\.0|192\.168\.0\.0|100\.64\.0\.0|169\.254\.(0\.0|169\.254)|2(24|40)\.0\.0\.0|10\.42\.0\.2[12]|10\.43\.0\.(0|1|50)|10\.0\.2\.(2|15)|1\.2\.3\.4|1\.1\.1\.1)$' || true)"
# public sites that are used, names inside the cluster, and invented one-word names in tests
found 'a host' "$(text 'https?://[A-Za-z0-9.-]+' | grep -vE '://(localhost|127\.0\.0\.1|192\.0\.2\.10|10\.0\.2\.(2|15)|10\.43\.0\.50|169\.254\.169\.254|([a-z0-9-]+\.)*(example|example\.(org|com|test))|github\.com|k3s\.io|storage\.googleapis\.com|cloud\.debian\.org|mirror\.gcr\.io|ghcr\.io|registry\.npmjs\.org|files\.pythonhosted\.org|proxy\.golang\.org|json-schema\.org|maven\.apache\.org|kubernetes\.default\.svc|[a-z0-9-]+(\.hosting-[a-z]+\.svc(\.cluster\.local)?)?|one\.test)\.?$' || true)"
found 'an e-mail address' "$(text '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z.]{2,}' | grep -vE '^test/(stacks/samples|unit/api\.test)\.ts:[0-9]+:(n@ap[pi]\.get|secret@git\.example)$|@(example\.(org|com|test|invalid)|users\.noreply\.github\.com)$' || true)"
# /home/user is a folder inside BuildKit's own image
found 'a path of a computer' "$(text '/(home|Users)/[A-Za-z0-9._-]+' | grep -vE '^src/builds\.ts:[0-9]+:/home/user$' || true)"
if git rev-parse -q --verify HEAD >/dev/null; then
  found 'an author' "$(git log --all --format='%ae%n%ce' | sort -u | grep -vE '@users\.noreply\.github\.com$|^noreply@github\.com$' || true)"
fi
[ "$bad" = 0 ] && echo "ok: nothing private found" || exit 1
