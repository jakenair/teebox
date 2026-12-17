#!/bin/bash
# createPaymentIntent eBay re-check for Bay Golf imports, end to end, Stripe + eBay STUBBED. Needs Java.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools@14 emulators:exec --config firebase.guest.json --only firestore,auth --project=demo-teebox-guest "node ebayCheckout.e2e.cjs"
