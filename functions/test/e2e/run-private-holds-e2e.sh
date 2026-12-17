#!/bin/bash
# A whole purchase with the buyer/payment ids kept off the public listing, Stripe STUBBED. Needs Java.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools@14 emulators:exec --config firebase.guest.json --only firestore,auth --project=demo-teebox-guest "node privateHolds.e2e.cjs"
