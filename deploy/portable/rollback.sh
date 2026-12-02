#!/usr/bin/env bash
# LEVEL-07 portable ЦУП rollback.
#
# Switches `current` back to the release recorded in `previous` (or to an explicitly named
# release) without rebuilding, reinstalling dependencies, or touching data. The release that
# was current before the rollback is kept, so the rollback itself is reversible.
set -euo pipefail

TARGET=""
SERVICE=""
HEALTH_URL=""
TO_RELEASE=""
RESTART=1

usage() {
  cat <<'USAGE'
usage: ./rollback.sh --target <dir> [options]

  --target <dir>      installation root; required
  --to <release-id>   release directory to return to; default: the recorded previous release
  --service <name>    systemd unit to restart after the switch
  --health <url>      health endpoint polled after the switch
  --no-restart        switch only; leave the service alone
  -h, --help          this text
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 ;;
    --to) TO_RELEASE="${2:-}"; shift 2 ;;
    --service) SERVICE="${2:-}"; shift 2 ;;
    --health) HEALTH_URL="${2:-}"; shift 2 ;;
    --no-restart) RESTART=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

if [ -z "$TARGET" ]; then
  echo "--target is required" >&2
  usage
  exit 2
fi

log() { printf '[rollback] %s\n' "$*"; }

if [ ! -L "$TARGET/current" ]; then
  echo "$TARGET/current is not a symlink; nothing to roll back" >&2
  exit 3
fi
CURRENT_TARGET="$(readlink "$TARGET/current")"

if [ -z "$TO_RELEASE" ]; then
  if [ ! -L "$TARGET/previous" ]; then
    echo "no previous release recorded under $TARGET" >&2
    exit 4
  fi
  TO_RELEASE="$(basename "$(readlink "$TARGET/previous")")"
fi

RELEASE_DIR="$TARGET/releases/$TO_RELEASE"
if [ ! -d "$RELEASE_DIR" ]; then
  echo "release not found: $RELEASE_DIR" >&2
  exit 5
fi
if [ ! -f "$RELEASE_DIR/SHA256SUMS" ]; then
  echo "release has no SHA256SUMS: $RELEASE_DIR" >&2
  exit 5
fi

log "verifying $TO_RELEASE"
if command -v sha256sum >/dev/null 2>&1; then
  ( cd "$RELEASE_DIR" && sha256sum -c --quiet SHA256SUMS )
else
  ( cd "$RELEASE_DIR" && shasum -a 256 -c SHA256SUMS >/dev/null )
fi

switch_to() {
  local release_path="$1"
  ln -sfn "$release_path" "$TARGET/.current.next"
  mv "$TARGET/.current.next" "$TARGET/current"
}

log "switching current -> releases/$TO_RELEASE (was $CURRENT_TARGET)"
switch_to "releases/$TO_RELEASE"
ln -sfn "$CURRENT_TARGET" "$TARGET/.previous.next"
mv "$TARGET/.previous.next" "$TARGET/previous"

if [ "$RESTART" -eq 1 ] && [ -n "$SERVICE" ]; then
  log "restarting $SERVICE"
  systemctl restart "$SERVICE"
  if [ -n "$HEALTH_URL" ]; then
    for attempt in $(seq 1 30); do
      if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
        log "health check PASS: $HEALTH_URL"
        exit 0
      fi
      sleep 1
    done
    echo "health check failed after rollback to $TO_RELEASE" >&2
    exit 6
  fi
fi

log "rolled back to $TO_RELEASE"
