#!/bin/bash
# Closing and reopening checkout, Stripe STUBBED. Needs Java.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools@14 emulators:exec --config firebase.guest.json --only firestore,auth --project=demo-teebox-guest "node checkoutReopen.e2e.cjs"
