# shellcheck shell=bash disable=SC2034
# Sourced: container engine for k3d. Rootless Podman by default; CONTAINER_ENGINE=docker on the GitHub runner.
E=${CONTAINER_ENGINE:-podman}
SAVE_FLAGS=
if [ "$E" = podman ]; then
  if ! grep -qw cpuset "/sys/fs/cgroup/user.slice/user-$UID.slice/user@$UID.service/cgroup.controllers"; then
    cat >&2 <<'MSG'
k3s needs the "cpuset" cgroup controller, which Fedora does not give to normal users. Run this once, then restart:

  sudo mkdir -p /etc/systemd/system/user@.service.d
  printf '[Service]\nDelegate=cpu cpuset io memory pids\n' | sudo tee /etc/systemd/system/user@.service.d/delegate.conf
  sudo systemctl daemon-reload
MSG
    exit 1
  fi
  systemctl --user start podman.socket
  export DOCKER_SOCK=$XDG_RUNTIME_DIR/podman/podman.sock DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock
  SAVE_FLAGS="-q -m"
fi
