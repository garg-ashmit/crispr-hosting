#!/usr/bin/env bash
# Stops the test VM and deletes it with its generated passwords. The downloaded base image stays unless --all is given.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -f dev/.vm/pid ]; then
  P=$(cat dev/.vm/pid); kill "$P" 2>/dev/null || true
  # Its ports are free only when it is really gone.
  for _ in $(seq 100); do kill -0 "$P" 2>/dev/null || break; sleep 0.2; done
fi
rm -rf dev/.secrets
if [ "${1:-}" = --all ]; then rm -rf dev/.vm; else rm -f dev/.vm/{disk.qcow2,volumes.qcow2,seed.iso,key,key.pub,user-data,meta-data,console.log,pid}; fi
