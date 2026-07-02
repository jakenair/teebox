# TeeBox — backlog

Cross-cutting tasks not tied to a specific web rev or iOS build. iOS-build-only
prep lives in `ios/IOS_BUILD_PREP.md`.

## Backend

- [ ] **Mirror `sellerVerified` → public `profiles/{uid}`** via the
      `account.updated` Stripe webhook, using the same pattern already used for
      `isPro` and `chargesReady`.
      - **Why:** `sellerVerified` currently lives only on `users/{uid}`, which is
        read-self-only (Firestore rules). A buyer can never read a seller's
        `users` doc, so `loadProfile()._user.sellerVerified` is always `false`
        for buyers — the "Verified" seller pill renders **only on the seller's
        own view**, never to buyers on listing detail or checkout.
      - **Prerequisite for:** finishing CRO **P3**'s "Verified before pay" goal.
        r138 shipped the seller **name** + no-flash (synchronous `PROFILE_CACHE`
        read) and fixed a latent bug (name was read from the non-existent
        `_user.displayName`); the **Verified pill for buyers is the remaining
        piece** and is blocked on this mirror.
      - **After the mirror exists:** update `sellerMetaHtml()` (detail identity
        row) and the `openCheckout` seller line to read the public flag. Keep
        the two call sites identical so detail + checkout stay consistent.

- [ ] **Fix 9 functions with concurrency>1 but <1 CPU (blocks ALL firebase-native
      deploys).** `firebase deploy` (even `--only functions:X`) runs a
      whole-codebase precheck and rejects: `onMessageHoldCreated`, `releaseHold`,
      `listMessageHolds`, `releaseListingHold`, `moderateListingOnUpdate`,
      `updateListing`, `updateProfile`, `markOrderShipped`, `confirmOrderDelivered`.
      Error: *"configured to allow concurrent execution and less than one full
      CPU. This is not supported."* gen2 requires ≥1 CPU when
      `maxInstanceRequestConcurrency > 1`.
      - **Impact:** `firebase deploy` is unusable until fixed; per-function
        `gcloud functions deploy <name> --source=./functions` bypasses the
        precheck (this is why the house deploy lane is gcloud).
      - **Two fix options (pick one, per function):**
        1. **Bump CPU to 1** — set `cpu: 1` (or memory ≥ the tier that yields 1
           vCPU) in each function's runtime options, keeping current concurrency.
        2. **Set concurrency to 1** — `concurrency: 1` in each function's options
           (allowed at <1 CPU); lower throughput per instance but valid.
      - Do NOT bundle with unrelated work: `moderateListingOnUpdate` is an
        `onDocumentUpdated` trigger — treat it with the #34 migration caution.
      - Discovered 2026-07-01 during the supervised onOrderCreatedEmail deploy.
