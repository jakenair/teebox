#!/bin/bash
# Shopify sync end-to-end test (Firestore/Auth/Storage emulators + a fake
# Shopify; no network). Needs Java. Copies the CURRENT rules in.
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules ../../../storage.rules .
npx --yes firebase-tools@14 emulators:exec --only firestore,auth,storage --project=demo-teebox "node shopify.e2e.cjs"
