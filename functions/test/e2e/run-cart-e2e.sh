#!/bin/bash
# Cart end-to-end test, Stripe stubbed (feat/cart). Needs Java.
# Copies the CURRENT rules in (the emulator only reads files inside this folder).
# Own ports (8180/9299) so it can run next to other local emulators.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools emulators:exec --config firebase.cart.json --only firestore,auth --project=demo-teebox-cart "node cart.e2e.cjs"
