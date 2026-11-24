#!/bin/bash
# Partner onboarding end-to-end (Firestore/Auth emulators). Needs Java.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules .
npx --yes firebase-tools emulators:exec --config firebase.partner.json --only firestore,auth --project=demo-teebox "node partnerAdmin.e2e.cjs"
