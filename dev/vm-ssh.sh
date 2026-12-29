#!/usr/bin/env bash
# Runs a command in the local test VM.
VM=$(dirname "$0")/.vm
exec ssh -q -i "$VM/key" -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=4 debian@127.0.0.1 "$@"
