#!/bin/bash
# refundOrder: off sale by default, seller Yes/No, takedowns, double-tap. Needs Java.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools@14 emulators:exec --config firebase.guest.json --only firestore,auth --project=demo-teebox-guest "node refundRelist.e2e.cjs"
