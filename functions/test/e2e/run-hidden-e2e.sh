#!/bin/bash
# Test accounts' listings are created hidden: emulator end-to-end. Needs Java.
# Ports come from the environment (defaults = the standard emulator ports), so
# it can run beside other emulators:
#   FS_PORT AUTH_PORT STORAGE_PORT HUB_PORT LOG_PORT CALLABLE_PORT SITE_PORT
# The config + rules are copied to a temp folder; nothing in the repo changes.
set -euo pipefail
cd "$(dirname "$0")"
HERE="$(pwd)"
TMP="$(mktemp -d)"
cp ../../../firestore.rules ../../../storage.rules "$TMP/"
cat > "$TMP/firebase.json" <<JSON
{"firestore":{"rules":"firestore.rules"},"storage":{"rules":"storage.rules"},
 "emulators":{"firestore":{"port":${FS_PORT:-8080},"websocketPort":${FS_WS_PORT:-9150}},"auth":{"port":${AUTH_PORT:-9099}},"storage":{"port":${STORAGE_PORT:-9199}},
  "hub":{"port":${HUB_PORT:-4400}},"logging":{"port":${LOG_PORT:-4500}},"singleProjectMode":true,"ui":{"enabled":false}}}
JSON
export CALLABLE_PORT="${CALLABLE_PORT:-5099}" SITE_PORT="${SITE_PORT:-8766}"
# Own temp dir: the Storage emulator keeps upload blobs under TMPDIR, and another
# emulator suite running at the same time can clear a shared one.
mkdir -p "$TMP/tmp"; export TMPDIR="$TMP/tmp"
cd "$TMP"
npx --yes firebase-tools@14 emulators:exec --config "$TMP/firebase.json" --only firestore,auth,storage --project=demo-teebox \
  "node $HERE/testListingsHidden.e2e.cjs"
