#!/usr/bin/env bash
# LEVEL-07 portable ЦУП install.
#
# Installs an already-built, self-contained release next to the running one and only then
# switches the `current` symlink. The previous release is remembered, so `rollback.sh`
# (or the automatic rollback below) can return to it without a rebuild and without network.
#
# This script never contacts Viva, never touches MongoDB, and never runs migrations.
# It only writes under --target. Running it against a real host is a deployment action and
# needs its own authorization; the package build itself does not.
set -euo pipefail

TARGET=""
SERVICE=""
HEALTH_URL=""
KEEP=5
RESTART=1
ALLOW_SHA=""
EXPECT_BASE=""
ALLOW_UNKNOWN_BASE=0
PREFLIGHT_ONLY=0

usage() {
  cat <<'USAGE'
usage: ./install.sh --target <dir> [options]

  --target <dir>      installation root (created when missing); required
  --service <name>    systemd unit to restart after the switch
  --health <url>      health endpoint polled after the switch
  --keep <n>          releases to keep, default 5
  --allow-sha <sha>   refuse to install unless the package was built from this commit
  --expect-base <sha> refuse to install unless <target>/current is this exact release
  --allow-unknown-base
                      proceed even when the installed base cannot be identified (records it)
  --preflight-only    run the read-only preflight and exit without touching anything
  --no-restart        copy and switch only; do not touch the service
  -h, --help          this text
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 ;;
    --service) SERVICE="${2:-}"; shift 2 ;;
    --health) HEALTH_URL="${2:-}"; shift 2 ;;
    --keep) KEEP="${2:-}"; shift 2 ;;
    --allow-sha) ALLOW_SHA="${2:-}"; shift 2 ;;
    --expect-base) EXPECT_BASE="${2:-}"; shift 2 ;;
    --allow-unknown-base) ALLOW_UNKNOWN_BASE=1; shift ;;
    --preflight-only) PREFLIGHT_ONLY=1; shift ;;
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
PACKAGE_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ ! -f "$PACKAGE_DIR/MANIFEST.json" ] || [ ! -f "$PACKAGE_DIR/SHA256SUMS" ]; then
  echo "run this script from an extracted portable package" >&2
  exit 2
fi

log() { printf '[install] %s\n' "$*"; }

verify_sums() {
  local dir="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    ( cd "$dir" && sha256sum -c --quiet SHA256SUMS )
  else
    ( cd "$dir" && shasum -a 256 -c SHA256SUMS >/dev/null )
  fi
}

log "verifying package digests"
verify_sums "$PACKAGE_DIR"

CANDIDATE="$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).candidate.sha" "$PACKAGE_DIR/MANIFEST.json")"
if [ -n "$ALLOW_SHA" ] && [ "$CANDIDATE" != "$ALLOW_SHA" ]; then
  echo "package was built from $CANDIDATE, expected $ALLOW_SHA" >&2
  exit 3
fi
log "candidate $CANDIDATE"

# Read-only preflight: identify the actually installed release and prove that the
# preserved production surface (residency, subscriptions, payments, tournaments,
# games, ...) is still present in this package before anything is copied.
log "preflight against $TARGET"
PREFLIGHT_ARGS=(--target "$TARGET" --package "$PACKAGE_DIR")
if [ -n "$EXPECT_BASE" ]; then
  PREFLIGHT_ARGS+=(--expect-base "$EXPECT_BASE")
fi
if [ "$ALLOW_UNKNOWN_BASE" -eq 1 ]; then
  PREFLIGHT_ARGS+=(--allow-unknown-base)
fi
set +e
node "$PACKAGE_DIR/preflight.mjs" "${PREFLIGHT_ARGS[@]}"
PREFLIGHT_RC=$?
set -e
if [ "$PREFLIGHT_RC" -ne 0 ]; then
  echo "preflight failed with exit code $PREFLIGHT_RC; nothing was installed" >&2
  exit "$PREFLIGHT_RC"
fi
if [ "$PREFLIGHT_ONLY" -eq 1 ]; then
  log "preflight-only requested; no files were written"
  exit 0
fi

RELEASE_ID="$(node -p "const m=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));m.candidate.sha.slice(0,12)+'-'+m.build.builtAt.replace(/[-:T]/g,'').slice(0,14)" "$PACKAGE_DIR/MANIFEST.json")"
RELEASES_DIR="$TARGET/releases"
mkdir -p "$RELEASES_DIR"
RELEASE_DIR="$RELEASES_DIR/$RELEASE_ID"
if [ -e "$RELEASE_DIR" ]; then
  echo "release $RELEASE_ID already installed at $RELEASE_DIR" >&2
  exit 4
fi

log "copying release $RELEASE_ID"
mkdir -p "$RELEASE_DIR"
( cd "$PACKAGE_DIR" && tar -cf - . ) | ( cd "$RELEASE_DIR" && tar -xf - )
verify_sums "$RELEASE_DIR"

PREVIOUS=""
if [ -L "$TARGET/current" ]; then
  PREVIOUS="$(readlink "$TARGET/current")"
elif [ -e "$TARGET/current" ]; then
  echo "$TARGET/current exists and is not a symlink; refusing to switch" >&2
  exit 5
fi

switch_to() {
  local release_path="$1"
  # Replace the symlink itself: `mv new current` would move the link *into* a
  # symlink-to-directory destination and silently keep the old release.
  ln -sfn "$release_path" "$TARGET/current"
}

# A release that predates this package has no SHA256SUMS of its own, and rollback refuses
# an unverifiable release. Record a read-only digest of the active release before switching
# so the automatic rollback stays available without modifying the running release directory.
if [ -n "$PREVIOUS" ]; then
  PREVIOUS_DIR="$TARGET/$PREVIOUS"
  if [ -d "$PREVIOUS_DIR" ] && [ ! -f "$PREVIOUS_DIR/SHA256SUMS" ]; then
    log "recording a rollback digest for $PREVIOUS"
    if command -v sha256sum >/dev/null 2>&1; then
      HASH_CMD="sha256sum"
    else
      HASH_CMD="shasum -a 256"
    fi
    ( cd "$PREVIOUS_DIR" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 $HASH_CMD ) > "$TARGET/previous.sha256"
    printf '%s\n' "$(basename "$PREVIOUS")" > "$TARGET/previous.sha256.release"
  fi
  ln -sfn "$PREVIOUS" "$TARGET/previous"
  log "previous release: $PREVIOUS"
fi

log "switching current -> releases/$RELEASE_ID"
switch_to "releases/$RELEASE_ID"

restart_and_check() {
  if [ "$RESTART" -eq 0 ] || [ -z "$SERVICE" ]; then
    return 0
  fi
  log "restarting $SERVICE"
  systemctl restart "$SERVICE"
  if [ -z "$HEALTH_URL" ]; then
    return 0
  fi
  local attempt
  for attempt in $(seq 1 30); do
    if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
      log "health check PASS: $HEALTH_URL"
      return 0
    fi
    sleep 1
  done
  return 1
}

if ! restart_and_check; then
  echo "health check failed after installing $RELEASE_ID" >&2
  if [ -n "$PREVIOUS" ]; then
    log "restoring previous release $PREVIOUS"
    switch_to "$PREVIOUS"
    if [ "$RESTART" -eq 1 ] && [ -n "$SERVICE" ]; then
      systemctl restart "$SERVICE" || true
    fi
  fi
  exit 6
fi

# Retention must never break the documented rollback: the release recorded in
# `previous` stays available whatever its age, exactly like the active release.
# Only the newest KEEP unprotected releases are kept; --keep 0 disables pruning.
if [ "$KEEP" -gt 0 ]; then
  ACTIVE_RELEASE="$(basename "$(readlink "$TARGET/current")")"
  PREVIOUS_RELEASE=""
  if [ -L "$TARGET/previous" ]; then
    PREVIOUS_RELEASE="$(basename "$(readlink "$TARGET/previous")")"
  fi
  RETENTION_LIST="$TARGET/.retention.list"
  ls -1t "$RELEASES_DIR" > "$RETENTION_LIST"
  kept=0
  while IFS= read -r release; do
    [ -n "$release" ] || continue
    if [ -n "$PREVIOUS_RELEASE" ] && [ "$release" = "$PREVIOUS_RELEASE" ]; then
      log "retaining previous release $release"
      continue
    fi
    [ "$release" = "$ACTIVE_RELEASE" ] && continue
    kept=$((kept + 1))
    if [ "$kept" -le "$KEEP" ]; then
      continue
    fi
    log "pruning old release $release"
    rm -rf "${RELEASES_DIR:?}/$release"
  done < "$RETENTION_LIST"
  rm -f "$RETENTION_LIST"
fi

log "installed $RELEASE_ID from candidate $CANDIDATE"