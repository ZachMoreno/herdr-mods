#!/bin/sh
# The Linux backend needs no build: backend.js talks MPRIS over the session D-Bus
# through busctl, which ships with systemd. This only checks that busctl is there
# and can reach the session bus.
set -eu
if ! command -v busctl >/dev/null 2>&1; then
  echo "busctl (systemd) is not on PATH; the Music Remote block needs it" >&2
  exit 1
fi
if ! busctl --user --json=short call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus ListNames >/dev/null 2>&1; then
  echo "busctl could not reach the session D-Bus" >&2
  exit 1
fi
echo "checked native/linux: busctl reaches the session D-Bus"
