#!/bin/bash
# Ship-from address hold: every path back to live, the daily check, the notice. Needs Java.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools@14 emulators:exec --config firebase.guest.json --only firestore,auth --project=demo-teebox-guest "node shipFromHold.e2e.cjs"
