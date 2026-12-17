#!/bin/bash
# CSV bulk upload end-to-end test (Seller Integrations Phase 1). Needs Java.
# Copies the CURRENT rules in (the emulator only reads files inside this folder).
set -euo pipefail
cd "$(dirname "$0")"
cp ../../../firestore.rules ../../../storage.rules .
npx --yes firebase-tools@14 emulators:exec --only firestore,auth,storage --project=demo-teebox "node bulkUpload.e2e.cjs"
