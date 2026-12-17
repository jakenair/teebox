#!/bin/bash
# Inventory, Popular, Users and Activity end to end, emulators only. Needs Java.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools@14 emulators:exec --config firebase.guest.json --only firestore,auth --project=demo-teebox-guest "node adminTools.e2e.cjs"
