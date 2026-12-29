#!/usr/bin/env bash
# Atomic SQLite checkpoint push into the PRIVATE bot DB repo (data/radar.sqlite ONLY).
# - Never force-pushes, never rebases binary SQLite blindly.
# - Uses scripts/merge-sqlite.mjs to merge live snapshot + remote SQLite in a SQL transaction so
#   no listing, sent_at, event_id, or newer rotated Matrix token is ever lost or re-sent.
set -euo pipefail

if [ "${CHECKPOINT_PUSH:-0}" != "1" ] && [ "${CHECKPOINT_PUSH:-0}" != "true" ]; then
  exit 0
fi

ACTIVE="${ACTIVE_DB:-${DB_PATH:-}}"
DB_DIR="${DB_DIR:-}"
DATA_BRANCH="${DATA_BRANCH:-main}"
RUNNER_TEMP="${RUNNER_TEMP:-/tmp}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_DIR="$(printf '%s' "$SCRIPT_DIR" | tr '\\' '/')"

if [ -z "$ACTIVE" ] || [ ! -f "$ACTIVE" ]; then
  echo "[checkpoint] ACTIVE_DB missing: $ACTIVE" >&2
  exit 1
fi
if [ -z "$DB_DIR" ] || [ ! -d "$DB_DIR/.git" ]; then
  echo "[checkpoint] DB_DIR is not a git repository: $DB_DIR" >&2
  exit 1
fi

if [ "${CHECKPOINT_SKIP_REMOTE_CHECK:-0}" != "1" ]; then
  EXPECTED_REMOTE="git@github.com:tohacars2005-hash/car-radar-jordan-bot.git"
  if [ "$(git -C "$DB_DIR" remote get-url origin)" != "$EXPECTED_REMOTE" ]; then
    echo "[checkpoint] unexpected origin remote; refusing to push" >&2
    exit 1
  fi
fi

cd "$DB_DIR"

for attempt in 1 2 3; do
  git fetch --quiet origin "$DATA_BRANCH"
  # Mixed reset: move branch ref + index to remote WITHOUT touching working-tree data/radar.sqlite (live DB).
  git reset -q "origin/$DATA_BRANCH"

  WORK="$(mktemp -d "$RUNNER_TEMP/cp-XXXXXX")"
  REMOTE_BLOB="$WORK/remote.sqlite"
  if git cat-file -e "origin/$DATA_BRANCH:data/radar.sqlite" 2>/dev/null; then
    git show "origin/$DATA_BRANCH:data/radar.sqlite" > "$REMOTE_BLOB"
  fi

  TARGET_DB="$DB_DIR/data/radar.sqlite"
  if [ ! -f "$TARGET_DB" ]; then
    cp "$ACTIVE" "$TARGET_DB"
  fi

  node "$SCRIPT_DIR/merge-sqlite.mjs" --target "$TARGET_DB" --active "$ACTIVE" --remote-blob "$REMOTE_BLOB"
  rm -rf "$WORK"

  git add -- data/radar.sqlite
  names=$(git diff --cached --name-only)
  if [ -n "$names" ] && [ "$names" != "data/radar.sqlite" ]; then
    echo "::error::Refusing to commit anything other than data/radar.sqlite: $names" >&2
    exit 1
  fi
  if git diff --cached --quiet; then
    echo "[checkpoint] data/radar.sqlite unchanged on $DATA_BRANCH"
    exit 0
  fi
  git commit -q -m "chore(radar): runner checkpoint $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if git push --quiet origin "HEAD:$DATA_BRANCH"; then
    echo "[checkpoint] pushed data/radar.sqlite to $DATA_BRANCH (attempt $attempt)"
    exit 0
  fi
  echo "[checkpoint] push attempt $attempt rejected (non-FF); re-merging..." >&2
  sleep 2
done

echo "[checkpoint] failed to push after 3 merge attempts (never force-pushed)" >&2
exit 1
