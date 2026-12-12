#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/ph-admin}"
REPO_BRANCH="${REPO_BRANCH:-main}"
SERVICE_NAME="${SERVICE_NAME:-phab-api}"

# CUP206 is an immutable runtime paired with a specific commercial renewal guard.
if [[ "$SERVICE_NAME" == phab-api-cup206 || "$SERVICE_NAME" == phab-api-cup206.service ||
      -d /etc/phab-residency || -d /var/lib/phab-cup206-handoff ]] ||
   systemctl cat phab-api-cup206.service >/dev/null 2>&1; then
  echo "CUP206 requires the verified runtime and residency handoff. Legacy install/update blocked." >&2
  exit 1
fi

if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
else
  SUDO="sudo"
fi

log() {
  printf '\n[%s] %s\n' "$(date +'%Y-%m-%d %H:%M:%S')" "$*"
}

if [ ! -d "$APP_DIR/.git" ]; then
  echo "Repository not found in ${APP_DIR}" >&2
  exit 1
fi

log "Updating source code"
$SUDO git -C "$APP_DIR" fetch --all --prune
$SUDO git -C "$APP_DIR" checkout "$REPO_BRANCH"
$SUDO git -C "$APP_DIR" pull --ff-only origin "$REPO_BRANCH"

log "Installing dependencies and rebuilding"
$SUDO npm --prefix "$APP_DIR" ci
$SUDO npm --prefix "$APP_DIR" run build

log "Restarting service ${SERVICE_NAME}"
$SUDO systemctl restart "$SERVICE_NAME"
$SUDO systemctl status "$SERVICE_NAME" --no-pager || true

log "Health check"
HEALTHCHECK_URL="${HEALTHCHECK_URL:-http://127.0.0.1:3000/api/health}"
HEALTHCHECK_ATTEMPTS="${HEALTHCHECK_ATTEMPTS:-30}"
HEALTHCHECK_SLEEP_SEC="${HEALTHCHECK_SLEEP_SEC:-1}"

healthcheck_ok="false"
for attempt in $(seq 1 "$HEALTHCHECK_ATTEMPTS"); do
  if curl -fsS "$HEALTHCHECK_URL"; then
    healthcheck_ok="true"
    break
  fi
  sleep "$HEALTHCHECK_SLEEP_SEC"
done

if [ "$healthcheck_ok" != "true" ]; then
  echo "Health check failed for ${HEALTHCHECK_URL} after ${HEALTHCHECK_ATTEMPTS} attempts" >&2
  exit 1
fi

log "Update completed"
