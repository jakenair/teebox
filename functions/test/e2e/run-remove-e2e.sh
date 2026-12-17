#!/bin/bash
# Seller "Remove listing" / "Put back" end to end. Needs Java.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools@14 emulators:exec --config firebase.guest.json --only firestore,auth --project=demo-teebox-guest "node removeListing.e2e.cjs"
