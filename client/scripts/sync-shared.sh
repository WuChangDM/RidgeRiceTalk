#!/usr/bin/env bash
set -euo pipefail

# Resolve script directory robustly (works regardless of caller's cwd)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Source (web/shared) and destination (src/shared) paths
SRC="$SCRIPT_DIR/../../web/shared"
DST="$SCRIPT_DIR/../src/shared"

# Files to sync (web/shared is the single source of truth)
FILES=(
  "api-core.ts"
  "types.ts"
  "errors.ts"
  "useModalFocus.ts"
)

echo "Syncing shared from $SRC to $DST"

# Validate source directory exists
if [ ! -d "$SRC" ]; then
  echo "ERROR: Source directory $SRC not found. Is web/ repo checked out alongside ridgericetalk-win/?" >&2
  exit 1
fi

# Ensure destination directory exists
mkdir -p "$DST"

# Copy files with force overwrite and count them
COUNT=0
for f in "${FILES[@]}"; do
  cp -f "$SRC/$f" "$DST/$f"
  COUNT=$((COUNT + 1))
done

echo "Done. $COUNT files synced."
