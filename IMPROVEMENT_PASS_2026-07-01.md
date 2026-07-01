# TeeBox Improvement Pass — 2026-07-01

Branch: `improvement-pass-2026-07-01` (off `main` @ `65bf2a1`). **Nothing pushed. Nothing deployed.**
All findings below are from a full-system read + 4 parallel read-only investigators
(Firestore rules, Cloud Functions reliability, frontend quality, Stripe money paths),
cross-referenced against `.internal-docs/SYSTEM_AUDIT_2026-06-25.md`.

> ⚠️ **RELOCATE BEFORE ANY MERGE TO MAIN.** The repo is public (GitHub Pages from
> root). This file contains internal security findings. Move it to
> `.internal-docs/` (gitignored) or delete it before this branch is merged/pushed
> to `main`. It is safe on this un-pushed branch only.

Committer identity note: commits landed as `Jake Nair <jakenair@MacBook-Pro-171.local>`
(no global git identity set); `git commit --amend --reset-author` if you want it
re-authored before merge.

---

## 1. What changed (from the actual commits)

Three commits, `git log main..HEAD`:

### A. Security — behavioral anti-phisher (`2f7097f`) · **functions + rules · NOT DEPLOYED**
New, additive; does **not** modify `moderateMessage` or any `#34` at-risk trigger.
- **`functions/lib/phishingScorer.js`** (new) — pure, dependency-free, unit-testable
  scorer. Weighted behavioral signals: off-platform **payment steering**
  (Venmo/Zelle/CashApp/"pay off-app"/wire/crypto/gift cards), **urgency** language,
  **links** (known-bad > shorteners > generic, layered on `knownBadDomains`),
  **contact exfiltration** (email/phone), and **new-account velocity** (only
  amplifies when it co-occurs with a link/payment signal, so eager new buyers
  aren't penalized). Score → `allow` / `flag` / `quarantine`.
- **`functions/antiPhisher.js`** (new) — `scoreMessagePhishing`
  (`onDocumentCreated` on `conversations/{cid}/messages/{messageId}`). Builds
  best-effort context (account age, recent-message velocity, admin
  `knownBadDomains`), scores, and writes findings to a new **`moderationQueue`**
  collection. **Fail-closed:** any scoring/context error writes a
  `failClosed:true` quarantine entry for human review — never a silent pass.
  Idempotent queue doc id per message (`msg_{cid}_{messageId}`).
- **`firestore.rules`** — `moderationQueue`: admin-read, server-write-only.
- **`functions/test/unit/phishingScorer.test.js`** (new) — 14 passing unit tests
  (pure, no emulator). `node --test test/unit/phishingScorer.test.js` → 14/14.
- **`functions/index.js`** — one `Object.assign(exports, require("./antiPhisher"))`
  wiring line, commented NOT DEPLOYED.

### B. Frontend a11y / contrast (`5d7344e`) · **web-only (`index.html`)**
- `:root` now defines **`--gold` (#d4af37), `--gray-50` (#f9f9f7), `--gray-600`
  (#5a5a54)**. These were used bare (no fallback): bare `var(--gold)` (e.g.
  `.nav-badge`) rendered a transparent/invisible badge; `var(--gray-50)` broke
  ~5 hover backgrounds; `var(--gray-600)` affected ~13 muted-text colors. `--gold`
  is set to the existing `#d4af37` fallback so `var(--gold, #d4af37)` usages are
  **visually unchanged** — only the broken bare usages are fixed.
- Upload-preview `<img>` in `renderPreviews` now has `alt`.

### C. Money-path defensive hardening (`ca74615`) · **functions (`index.js`) · NOT DEPLOYED**
All additive; happy path unchanged.
- **`handleDisputeFundsWithdrawn`** — on a **failed** Stripe transfer reversal the
  old code fell through and still wrote `sellerDebited:true`, corrupting the
  seller balance record. Now on failure it writes `sellerDebited:false` +
  `failedReversal` + `reversalError` and returns; `sellerDebited:true` only on
  actual success. **(This was the single highest-severity money bug found.)**
- **`handlePaymentSucceeded`** — `newSold` clamped with `Math.min(totalQty, …)`
  so concurrent/duplicate webhook deliveries can't violate the inventory
  invariant (`quantitySold > quantity`).
- **`createPaymentIntent`** — the fire-and-forget `captureFraudSignal()` is now
  `Promise.resolve(...).catch(logger.error)` so a rejection can't surface as an
  unhandledRejection in the checkout path.

### Verified, no change needed
- **`.internal-docs/` gitignore** — audit flagged it unignored; it is **already
  ignored** (`.gitignore:116-120`). Stale finding.
- **`build:emails`** — **not stale** (no `.jsx` newer than `functions/emails-build/`).
  No rebuild needed.

---

## 2. Found but NOT changed (and why)

### 2.1 Email-trigger `.catch` gaps — ENTANGLED with the #34 at-risk triggers ⚠️
Agent found ~7 `sendTemplated()` calls inside `emailTriggers.js` triggers with no
`.catch`, so a failed send throws → the trigger retries forever / swallows
silently. **I did not touch them** because they live in the **same file** as two
of the `#34` at-risk `onDocumentUpdated` triggers — and `gcloud functions deploy`
of anything in `emailTriggers.js` **redeploys every function in that file**,
including the at-risk ones, which violates the "do not redeploy the at-risk
triggers before migration" rule.

Precise inventory (`functions/emailTriggers.js`):
| Line | Function | Trigger type | Safe to edit+deploy alone? |
|---|---|---|---|
| 335/345 | `onOrderLabelEmail` | **onDocumentUpdated** | ❌ **#34 at-risk** — migrate first |
| 359 | `onOrderShippingStatusEmail` | **onDocumentUpdated** | ❌ **#34 at-risk** — migrate first |
| 452 | `onPayoutReleasedEmail` | onDocumentCreated | ✅ (but shares the file) |
| 475 | `onRefundEmail` | onDocumentCreated | ✅ (but shares the file) |
| 604 | `abandonedDraftScheduler` | onSchedule | ✅ (but shares the file) |
| 638 | `reviewRequestScheduler` | onSchedule | ✅ (but shares the file) |
| 683 | `winBackScheduler` | onSchedule | ✅ (but shares the file) |
| 719 | `weeklyDigestScheduler` | onSchedule | ✅ (but shares the file) |

**Migration path (do this first, then the `.catch` fixes are free):** copy the two
`onDocumentUpdated` triggers to `onDocumentWritten` equivalents (guard for
create/delete: `const before = event.data.before.data(); const after =
event.data.after?.data(); if (!after) return;` then the existing before/after
diff logic), verify idempotency, deploy the new `onDocumentWritten` versions, then
delete the old `onDocumentUpdated` exports in a follow-up deploy. Once the file no
longer contains at-risk `onDocumentUpdated` triggers, add
`.catch((e) => logger.error("<fn>: send failed", e))` to all 7 `sendTemplated()`
calls (and set the "sent" flag only inside `.then`, so a failed send retries
instead of being marked done). I wrote the new anti-phisher as `onDocumentCreated`
precisely to avoid adding to this debt.

### 2.2 Other money-path gaps (agent 4) — documented, not applied (need emulator test before a money deploy)
- `index.js:~624` — `pendingPaymentIntentId` write happens **outside** the
  reservation transaction; if it fails the reservation is stranded with no PI
  pointer. Fix = retry loop + rollback on permanent failure.
- `index.js:~5677` — `refunds/{id}` producer doc `.create()` after a successful
  Stripe refund isn't retried; a transient failure = **silent refund** (buyer
  never gets the RefundIssued email). Fix = 3-attempt retry (ignore ALREADY_EXISTS).
- `emailTriggers.js:~1105` (`confirmOrderDelivered`) — referral credit failure is
  swallowed → **lost $10 credit**. Fix = write `referralCreditNeeded:true` marker
  + opsAlert so a reconcile sweep retries.
- `missingProducers.js:~585` (`stripeConnectWebhook`) — success-marker write has
  no permanent-marker fallback (platform webhook has one at `index.js:~858`); a
  marker-write failure re-runs the handler on redelivery. Fix = mirror the
  permanent-marker pattern.
- `index.js:~1052` (`handleDisputeOpened`) — no existence check before writing
  `orders/{dispute.payment_intent}`; a malformed PI id creates a garbage order
  doc. Fix = `orderSnap.exists` guard.
- `index.js:~500-509` — **fee math duplicated** inline instead of calling
  `computeFees()` from `lib/fees.js` (audit P2). Values identical today; latent
  drift. Fix = wire `computeFees` (the deferred money-math deploy) + a parity test.
- `index.js:1177/5719` — `captureServerEvent({...})` unawaited (multi-line calls).
  Same class as the 632 fix I applied; left as-is because they're multi-line and
  telemetry-only (worst case: an unhandledRejection log). Wrap each in
  `Promise.resolve(...).catch(...)`.
- `emailTriggers.js:~215-248` (`resendWebhook`) — bounce/complaint do 2-3
  sequential writes without a transaction → partial-write drift. Wrap in a
  Firestore transaction.

### 2.3 Firestore rules (agent 1) — documented, not applied (risk of rejecting legit writes)
- **P1 · `gameScores` world-readable (`firestore.rules:1035` `allow read: if
  true`)** exposes `userId` for every player → user enumeration + PII linkage.
  This is the "leaderboard privacy" concern. **Not fixed** because the correct fix
  is a 3-part coordinated change (see design below) that can't be validated without
  deploying + rewriting the leaderboard query in the 1 MB `index.html`.
  **Proposed design:** a denormalized public projection
  `bingoLeaderboardPublic/{date}/entries/{id}` containing **only** `displayName`,
  `correctCount`, `streak`, `rank`, `country` (NO `userId`, random doc ids to
  prevent rank-scraping enumeration); `allow read: if true; allow write: if
  false;` (server-only). A new writer (additive; do **not** modify the #34-risky
  `onBingoWinAggregate`) populates it; the client leaderboard reads the projection
  instead of `gameScores`; then `gameScores` read tightens to
  `if request.auth != null`. Guests still see the leaderboard via the projection.
- **P2 · missing `hasOnly()` field whitelists** on create rules: disputes
  (`~426`), reports (`~449`), offers (`~955-971`), conversations (`~751`),
  savedSearches (`~896`), and a **dead `bids` rule** (`~502-514`, the bid model was
  removed at r116/r135 — the rule is dead config). **Not applied** because an
  over-strict `hasOnly()` list rejects legitimate writes; each needs its real
  write shape confirmed against the client + the emulator rules test
  (`npm run test:rules`) before deploy. Field lists from the agent are in the
  investigation output; treat as a starting point, not authoritative.

### 2.4 Frontend (agent 3) — documented, not applied
- **Dead bid/ask/offer code** r135 missed: unreachable body of `openMakeOfferModal`
  (after its early `return`, ~`13634-13661`), unused `#makeOfferBackdrop` /
  `#counterOfferBackdrop` markup (~`3757-3797`), and offer-only CSS (~`365-392`).
  Genuinely dead (feature is `display:none` + no action handlers). **Not removed**
  this pass — block deletion in the 1 MB single file warrants a careful, isolated
  diff; queued as its own web commit. Additive/low-risk but wanted a clean review.
- **`loading="lazy"` grid pop-in** — 9 usages; some are legitimately below-fold
  lists. **Not blanket-flipped** to eager (would eagerly load off-screen images =
  perf regression). Correct fix = `loading="eager"` + `fetchpriority="high"` only
  for the **first ~6 above-fold** grid cards (mirror the avatar fix at ~`15695`),
  lazy for the rest.

### 2.5 From the audit, still open (not in this pass's safe scope)
- **App Check monitor-only (P1)** — `appCheckOk()` is `return true`; functions
  enforce nowhere. Entire write+money surface reachable by non-app clients.
  Coordinated launch flip (verify web/iOS mint tokens FIRST). Cannot agent-flip.
- **#34 bare `onUpdate` money triggers** — `aggregateSellerStats` (sold-count +
  revenue), `redeemReferralCredit` ($10), `syncWatchlistCount` — dropped events =
  silent money/state loss. Migrate to `onDocumentWritten` + `onSchedule` reconcile.
- **"balls" HOLD-for-review (P1)** — allowlist mitigation shipped; the real fix
  (hold-for-review queue instead of silent-delete, and don't fail-open on scan
  error) is unbuilt.
- **Image moderation fails open** (P2), **single-email admin SPOF** (P2/P1-if-team),
  **secret pinning inconsistency** (`refundOrder` pins `ADMIN_ALLOWLIST:1` → stale
  admin trusted), **4 ops `onRequest` triggers behind a guessable static header**
  (P2), **`isSmokeTestUser` on 1 public profile** (P2 data backfill).

### 2.6 Ops alerting — `SMOKE_ALERT_WEBHOOK` / `OPS_ALERT_WEBHOOK`
**What breaks when it's invalid/unset:** `opsAlert()` (imported across many
functions) and the hold ops-alert (`onMessageHoldCreated`, and the new
anti-phisher's implicit review queue) can't deliver — moderation holds + fraud
findings land in Firestore/`moderationQueue` but **no human is paged**. It's
`:latest`, so a valid URL auto-applies on cold start (no redeploy).
**The fill-in is a secret value, not a code line:**
```
firebase functions:secrets:set OPS_ALERT_WEBHOOK   # paste the Slack/Discord webhook URL
# (and SMOKE_ALERT_WEBHOOK if that name is the one wired in your alert path)
```
No code stub added (a TODO comment in `opsAlert.js` would force a wide redeploy of
every importer). Confirm which secret name your alert path reads before setting.

---

## 3. Ordered deploy plan (for when you're back)

House rules: `gcloud functions deploy <name> --source=./functions`;
`npm run build:emails` first for any email-touching function; web ships by pushing
`main` (GitHub Pages). **Prerequisite:** reset `project.pbxproj` to `68 / 1.6.2`
first (see §5) — it is NOT part of any deploy here.

**Step 0 — merge/cherry-pick this branch's commits to `main` as desired, and
RELOCATE this report out of the repo root (public).**

**Step 1 — Rules (deploy WITH the anti-phisher function; the function writes
`moderationQueue`, the rule guards it):**
```
firebase deploy --only firestore:rules --project teebox-market
```
Only the additive `moderationQueue` rule changed. Safe (deny-by-default; no
existing rule loosened).

**Step 2 — Functions (all in `./functions`):**
- New anti-phisher trigger (additive, no #34 impact):
```
gcloud functions deploy scoreMessagePhishing --source=./functions --region=us-central1 --gen2
```
- Money-path hardening lives inside existing `index.js` functions
  (`createPaymentIntent`, `stripeWebhook`). Redeploy those two — both are
  `onRequest`, **not** `#34` at-risk:
```
gcloud functions deploy createPaymentIntent --source=./functions --region=us-central1 --gen2
gcloud functions deploy stripeWebhook       --source=./functions --region=us-central1 --gen2
```
- **build:emails is NOT required for this pass** — no email templates or
  email-touching functions changed. (Run `cd functions && npm run build:emails`
  only when you later deploy `emailTriggers.js` per §2.1.)

**Step 3 — Web (only if you take the frontend commit `5d7344e`):**
- `index.html` CSS-token + alt changes are web-only. Before pushing, bump
  `sw.js` `CACHE_VERSION` (`…-r138` → `…-r139`), then:
```
git push origin main     # GitHub Pages auto-deploys teeboxmarket.com
```
- These are **web-now / iOS-on-Build-69** (frozen Build 68 bundle is unaffected).

**Lane summary:** rules = `moderationQueue` only · functions = `scoreMessagePhishing`
(new) + `createPaymentIntent` + `stripeWebhook` · web = `index.html`(+`sw.js` bump).
Nothing here touches the frozen iOS bundle or `capacitor.config.ts`.

---

## 4. Top 5 highest-risk remaining issues

1. **App Check is a no-op (P1).** `appCheckOk()` returns `true`; functions enforce
   nowhere. The entire write + money surface is reachable by scripted non-app
   clients. Highest systemic risk. Fix = coordinated launch flip after confirming
   token minting.
2. **#34 bare `onUpdate` money triggers lose money silently.**
   `aggregateSellerStats` / `redeemReferralCredit` / `syncWatchlistCount` have no
   synchronous backstop; a dropped event = lost sold-counts, revenue, and $10
   referral credits with no reconcile. Migrate to `onDocumentWritten` + scheduled
   reconcile.
3. **`gameScores` leaderboard leaks `userId` to the world (P1).** Enumeration +
   PII linkage. Fix = denormalized public projection (design in §2.3).
4. **Dispute/refund flow gaps (partially hardened here).** The false-`sellerDebited`
   bug is now fixed, but refund-doc write isn't retried (silent refund), the
   Connect webhook lacks a permanent-marker fallback (re-runs), and
   `handleDisputeOpened` writes garbage docs for malformed PIs. All money-path.
5. **Admin SPOF + stale secret pinning.** One hardcoded admin email = full control
   of refunds/bans/takedowns; `refundOrder` pins `ADMIN_ALLOWLIST:1` so a
   removed/compromised admin stays trusted until redeploy. Fix = custom claims +
   ≥2 admins/hardware-key 2FA; standardize secret to `:latest` or document a
   rotation runbook.

---

## Test status
- `functions/test/unit/phishingScorer.test.js` — **14/14 pass** (pure, no deps).
- Other suites (`bingoServerScoring.test.js`, `moderation/contentFilter.test.js`)
  **error on missing modules** (`firebase-functions`, `bad-words`) because
  `functions/node_modules` is not installed in this environment — **environmental,
  not a regression** from this pass. Run `cd functions && npm install` then
  `npm test` to exercise the full suite. The anti-phisher scorer was kept
  dependency-free specifically so it tests without the install.

## Uncommitted at hand-off
- `ios/App/App.xcodeproj/project.pbxproj` shows the **recurring version drift
  (68→76, 1.6.2→1.6.3)** — NOT part of this pass, NOT mine, left unstaged. **Reset
  to 68 / 1.6.2 before any Build 68 archive.** (Root cause: Xcode Organizer/General
  auto-versioning — turn it off.) No work-in-progress of mine was left uncommitted.
