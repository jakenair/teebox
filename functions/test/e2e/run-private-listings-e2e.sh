#!/bin/bash
# Hidden, removed and flagged listings are private: every hide, restore, delete and payment path. Needs Java.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools@14 emulators:exec --config firebase.guest.json --only firestore,auth --project=demo-teebox-guest "node privateListings.e2e.cjs"
