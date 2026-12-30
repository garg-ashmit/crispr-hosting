#!/usr/bin/env bash
# Runs the commands of one section of RUNBOOK.txt in the test VM, exactly as they are written there (the lines that begin with "VM$").
#   runbook.sh <section title> <commit> <disk> <domain> <address of the sign-in's keys>
set -euo pipefail
cd "$(dirname "$0")/.."
awk -v t="$1" '/^[A-Z=]/{on=index($0,t)==1} on && /^ *VM\$ /{sub(/^ *VM\$ /,""); print}' RUNBOOK.txt > dev/.secrets/steps
[ -s dev/.secrets/steps ] || { echo "RUNBOOK.txt has no commands under $1" >&2; exit 1; }
while IFS= read -r -u 3 line; do
  line=${line//<commit>/$2}; line=${line//<disk>/$3}; line=${line//<domain>/$4}; line=${line//<keys>/$5}
  [[ "$line" != *"<"[a-z]*">"* ]] || { echo "unknown placeholder: $line" >&2; exit 1; }
  echo "VM\$ $line"
  dev/vm-ssh.sh "$line" < /dev/null
done 3< dev/.secrets/steps
