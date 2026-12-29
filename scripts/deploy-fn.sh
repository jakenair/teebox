#!/bin/bash
# Sanctioned Cloud Function deploy (2026-07-31). This is THE way to deploy a
# function — it deploys via the gcloud house lane AND stamps
# .deploy-manifest.json with the git SHA that shipped, so check-deploy-drift.mjs
# can tell function-level truth instead of guessing from timestamps.
#
# Raw `gcloud functions deploy` still works, but it does NOT bump the manifest,
# so check-deploy-drift will flag that function as "deployed outside wrapper —
# reconcile" on the next run. That nag is deliberate: it makes the raw path
# self-announcing rather than silently rotting the manifest.
#
# REGION (founder ruling 2026-09-24): this script used to hardcode
# --region=us-central1. That was safe only while every function lived there.
# Three now live in us-east1 (optimizeListingPhoto, optimizePassportPhoto,
# optimizeAvatar — all Storage triggers on the us-east1 bucket), and a
# hardcoded region would not have failed loudly: `gcloud functions deploy`
# CREATES a function when none exists in the target region, so deploying
# optimizePassportPhoto would have silently stood up a SECOND copy in
# us-central1 while the real one kept serving from us-east1. Two live copies
# of a Storage trigger means every upload processed twice.
#
# So the region is now resolved from the function's OWN live deployment, and
# anything ambiguous is a hard stop:
#   - found in exactly one region  → deploy there
#   - not deployed anywhere        → refuse (see below)
#   - found in more than one       → refuse (a past mis-deploy; reconcile first)
#
# This script deliberately cannot CREATE a function. A new function needs its
# trigger flags (event type, bucket, trigger region, service account), which
# only the author knows; creating it here from defaults is how you get a
# function wired to the wrong thing. Create new functions with explicit raw
# gcloud flags matched to a deployed sibling, then use this script forever
# after — and stamp the manifest by hand for that first deploy.
#
# Usage:  scripts/deploy-fn.sh [options] <functionName> [<functionName> ...]
#
# Options (added 2026-12-07). A plain `gcloud functions deploy` KEEPS the live
# memory, CPU, retry and secrets, so a `memory:`/`retry:`/`secrets:` change in
# code does nothing unless it is passed here. Options apply to every function
# named in the same run.
#   --memory=512Mi        set memory
#   --cpu=1               set CPU (required with --memory of 512Mi or more:
#                         gen2 refuses CPU < 1 when concurrency > 1)
#   --retry | --no-retry  event-trigger retry on/off
#   --update-secrets=ENV=SECRET:VERSION   add/replace a secret (repeatable)
#   --dry-run             resolve regions, print the exact gcloud command and
#                         the manifest entry, change nothing
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

PROJECT="teebox-market"
export GCLOUD_PROJECT="$PROJECT"

DRY=0; MEM=""; CPU=""; RETRY=""; SECRETS=(); FNS=()
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --memory=*) MEM="${a#*=}" ;;
    --cpu=*) CPU="${a#*=}" ;;
    --retry) RETRY="on" ;;
    --no-retry) RETRY="off" ;;
    --update-secrets=*) SECRETS+=("${a#*=}") ;;
    --*) echo "✖ unknown option $a"; exit 1 ;;
    *) FNS+=("$a") ;;
  esac
done
if [ "${#FNS[@]}" -lt 1 ]; then echo "usage: scripts/deploy-fn.sh [--memory=X --cpu=N --retry|--no-retry --update-secrets=ENV=SECRET:VER --dry-run] <fn> [<fn> ...]"; exit 1; fi
for s in ${SECRETS[@]+"${SECRETS[@]}"}; do
  [[ "$s" =~ ^[A-Z0-9_]+=[A-Za-z0-9_-]+:([0-9]+|latest)$ ]] || { echo "✖ --update-secrets wants ENV=SECRET:VERSION, got '$s'"; exit 1; }
done
if [ -n "$MEM" ]; then
  [[ "$MEM" =~ ^[0-9]+(Mi|Gi)$ ]] || { echo "✖ --memory wants e.g. 512Mi or 1Gi, got '$MEM'"; exit 1; }
  MEM_MI="${MEM%Mi}"; [[ "$MEM" == *Gi ]] && MEM_MI=$(( ${MEM%Gi} * 1024 ))
  if [ "$MEM_MI" -ge 512 ] && [ -z "$CPU" ]; then
    echo "✖ --memory=$MEM needs --cpu=1 (gen2 rejects CPU < 1 with concurrency > 1)"; exit 1
  fi
fi
[ -z "$CPU" ] || [[ "$CPU" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "✖ --cpu wants a number, got '$CPU'"; exit 1; }
EXTRA=()
[ -n "$MEM" ] && EXTRA+=("--memory=$MEM")
[ -n "$CPU" ] && EXTRA+=("--cpu=$CPU")
[ "$RETRY" = "on" ] && EXTRA+=("--retry")
[ "$RETRY" = "off" ] && EXTRA+=("--no-retry")
if [ "${#SECRETS[@]}" -gt 0 ]; then EXTRA+=("--update-secrets=$(IFS=,; echo "${SECRETS[*]}")"); fi
set -- "${FNS[@]}"
if [ "$DRY" = 0 ] && [ -n "$(git status --porcelain functions/)" ]; then
  echo "⚠ functions/ has uncommitted changes — commit first so the manifest SHA is meaningful."
  exit 1
fi
SHA="$(git rev-parse HEAD)"
MANIFEST=".deploy-manifest.json"
[ -f "$MANIFEST" ] || [ "$DRY" = 1 ] || echo "{}" > "$MANIFEST"

# One API call for the whole project; emits "<name> <region>" per line.
echo "→ resolving deployed regions…"
REGION_MAP="$(mktemp)"
trap 'rm -f "$REGION_MAP"' EXIT
gcloud functions list --project="$PROJECT" --format=json \
  | node -e "
    let s=''; process.stdin.on('data',d=>s+=d).on('end',()=>{
      let j; try { j = JSON.parse(s); } catch (e) { process.exit(3); }
      for (const f of j) {
        const m = String(f.name||'').match(/\/locations\/([^/]+)\/functions\/(.+)\$/);
        if (m) console.log(m[2] + ' ' + m[1]);
      }
    });" > "$REGION_MAP"

if [ ! -s "$REGION_MAP" ]; then
  echo "✖ could not list deployed functions — refusing to guess a region."
  exit 1
fi

# Resolve every requested function BEFORE deploying any of them, so a typo in
# the third argument doesn't leave the first two half-shipped.
for FN in "$@"; do
  MATCHES="$(awk -v f="$FN" '$1==f{print $2}' "$REGION_MAP")"
  COUNT="$(printf '%s\n' "$MATCHES" | grep -c . || true)"
  if [ "$COUNT" -eq 0 ]; then
    echo "✖ $FN is not deployed in any region."
    echo "  This script only UPDATES existing functions — it will not create one,"
    echo "  because a new function needs trigger flags it cannot infer."
    echo "  Create it with raw gcloud (flags matched to a deployed sibling), then"
    echo "  stamp $MANIFEST by hand. See the header of this script."
    exit 1
  fi
  if [ "$COUNT" -gt 1 ]; then
    echo "✖ $FN is deployed in MORE THAN ONE region:"
    printf '    %s\n' $MATCHES
    echo "  That is a past mis-deploy. Delete the wrong one before shipping."
    exit 1
  fi
done

# FIXED EGRESS IP (2026-12-05, founder-approved): the functions that call a
# shop's Shopify Admin API must leave Google from ONE static IP, 136.65.88.108
# (address teebox-shopify-egress), because Shopify rejects Admin API calls from
# IPs outside the app's allowlist (403). They use Direct VPC egress on network
# teebox-egress / subnet teebox-egress-uc1, all traffic, through Cloud NAT
# teebox-egress-nat. The setting lives on the function (serviceConfig), so it
# is passed again on every deploy of these functions. Add a function here only
# if its code calls https://{shop}.myshopify.com/admin/... ; do NOT add the rest
# of TeeBox (Stripe, Resend, Shippo stay on Google's shared egress).
SHOPIFY_EGRESS_FNS=" shopifyAuth shopifyImportWorker shopifyReconcile shopifyOnListingSold shopifyEventWorker shopifyRevokeWorker shopifyDoubleSaleWorker shopifyStockCheck shopifyOnRestockRequest "
EGRESS_FLAGS=(--network=teebox-egress --subnet=teebox-egress-uc1 --direct-vpc-egress=all)

for FN in "$@"; do
  REGION="$(awk -v f="$FN" '$1==f{print $2}' "$REGION_MAP")"
  # Per-function flags: the overrides passed on the command line, plus the
  # fixed egress IP for the functions that call Shopify's Admin API.
  FN_EXTRA=(${EXTRA[@]+"${EXTRA[@]}"})
  case "$SHOPIFY_EGRESS_FNS" in *" $FN "*) FN_EXTRA+=("${EGRESS_FLAGS[@]}"); echo "  (Shopify Admin API function: keeping the fixed egress IP)";; esac
  CMD=(gcloud functions deploy "$FN" --source=./functions --region="$REGION" --gen2 --project="$PROJECT" --quiet ${FN_EXTRA[@]+"${FN_EXTRA[@]}"})
  # what the manifest records besides sha/at/region: only the overrides passed
  FLAGS_JSON="$(MEM="$MEM" CPU="$CPU" RETRY="$RETRY" SEC="$(IFS=,; echo "${SECRETS[*]+"${SECRETS[*]}"}")" node -e '
    const e=process.env, f={};
    if (e.MEM) f.memory=e.MEM; if (e.CPU) f.cpu=e.CPU; if (e.RETRY) f.retry=e.RETRY==="on";
    if (e.SEC) f.secrets=e.SEC.split(",").map(s=>s.split("=")[0]);
    process.stdout.write(Object.keys(f).length ? JSON.stringify(f) : "");')"
  if [ "$DRY" = 1 ]; then
    echo "→ [dry run] would deploy $FN @ ${SHA:0:7} to $REGION:"
    echo "    ${CMD[*]}"
    echo "    manifest: \"$FN\": {sha: ${SHA:0:7}…, at: $(date -u +%F), region: $REGION${FLAGS_JSON:+, flags: $FLAGS_JSON}}"
    continue
  fi
  echo "→ deploying $FN @ ${SHA:0:7} to $REGION ${FN_EXTRA[*]+"${FN_EXTRA[*]}"}"
  "${CMD[@]}"
  # stamp the manifest (node for safe JSON edit; region recorded so drift
  # checks and future readers can see where this actually landed; flags only
  # when overrides were passed, so the record shows why live settings changed)
  FN="$FN" REGION="$REGION" SHA="$SHA" MANIFEST="$MANIFEST" FLAGS_JSON="$FLAGS_JSON" node -e "
    const fs=require('fs');
    const M=process.env.MANIFEST;
    const m=JSON.parse(fs.readFileSync(M,'utf8'));
    const e={sha:process.env.SHA, at:new Date().toISOString().slice(0,10), region:process.env.REGION};
    if (process.env.FLAGS_JSON) e.flags=JSON.parse(process.env.FLAGS_JSON);
    m[process.env.FN]=e;
    const sorted={}; Object.keys(m).sort().forEach(k=>sorted[k]=m[k]);
    fs.writeFileSync(M, JSON.stringify(sorted,null,2)+'\n');
  "
  echo "✓ $FN deployed to $REGION + manifest stamped"
done
if [ "$DRY" = 1 ]; then echo "→ dry run: nothing deployed, manifest unchanged."; exit 0; fi
echo "→ commit .deploy-manifest.json so the record persists."
