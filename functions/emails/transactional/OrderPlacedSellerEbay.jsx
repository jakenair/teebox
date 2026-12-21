const React = require("react");
const {
  Base, Button, H1, P, Kicker, ProductRow, Receipt, ReceiptRow, Amount, NextStep,
} = require("../layout/Base");

// `shippoEnabled` is computed server-side in onOrderCreatedEmail
// (emailTriggers.js). When false (v1 default) the CTA points to a help page
// and the copy says "use any carrier"; when true it points at the in-app
// label flow. Templates are pure renderers — the boolean is passed via ctx.
// 2026-12-09: imported eBay shops only (lib/ebaySource). Same sale email as OrderPlacedSeller, led by an "end it on eBay"
// block, because the item is still listed in the seller's eBay store. Chosen in onOrderCreatedEmail only when
// lib/ebaySource says the listing is one of their eBay imports; no other seller ever gets this template.
function OrderPlacedSellerEbay({order = {}, seller = {}, listing = {}, shippoEnabled = false, ebay = null}) {
  const orderId = order.id || "—";
  const title = listing.title || "your item";
  // Structure 2: order.amountCents = item + buyer-paid shipping, so the
  // seller's receipt is built from itemCents (their sale) — shipping never
  // touches their math. Legacy orders (no itemCents) were item-only.
  const itemVal = Number.isFinite(order.itemCents)
    ? order.itemCents : numOr(order.amountCents);
  const sale = formatUsd(itemVal);
  const payout = formatUsd(order.sellerPayoutCents);
  const feeCents = Number.isFinite(order.platformFeeCents)
    ? order.platformFeeCents
    : itemVal - numOr(order.sellerPayoutCents);
  const fee = feeCents > 0 ? `−${formatUsd(feeCents)}` : "—";
  // 2026-12-21: a Pro fee (6%, or the $1.70 minimum, when below standard;
  // lib/fees.js) is labelled as such. Everything else keeps the old label.
  const stdFee = Math.round(itemVal * 0.085);
  const feeLabel = feeCents !== stdFee && feeCents === Math.round(itemVal * 0.06) ? "TeeBox Pro fee · 6%"
    : feeCents !== stdFee && feeCents === 170 ? "TeeBox Pro fee · $1.70 minimum" : "TeeBox fee · 8.5%";
  const dashboardUrl = `https://teeboxmarket.com/orders/${orderId}`;
  const helpUrl = "https://teeboxmarket.com/support.html#shipping";

  const ctaHref = shippoEnabled ? dashboardUrl : helpUrl;
  const ctaLabel = shippoEnabled ? "Print prepaid label" : "How to ship your item";
  const buyerCity = (order.shipping && order.shipping.address && order.shipping.address.city) || null;
  // 2026-11-21: tell the seller which box the label assumes.
  const box = shipBoxFor(order, listing);
  const shipByDay = shipByFor(order);

  return (
    <Base
      preview={ebay ? `END THIS ON EBAY NOW: eBay #${ebay.itemId}. You sold ${title} on TeeBox.` : `You sold ${title} — your payout is ${payout}. Ship within 3 business days.`}
      uid={seller.uid}
      category="transactional"
    >
      {ebay ? (
        <div style={{background: "#b42318", color: "#ffffff", borderRadius: "10px", padding: "16px 18px", margin: "0 0 20px"}}>
          <div style={{fontSize: "20px", fontWeight: 800, letterSpacing: "0.5px", margin: "0 0 6px"}}>END THIS ON EBAY NOW</div>
          <div style={{fontSize: "15px", lineHeight: "1.45", margin: "0 0 12px"}}>
            This item sold on TeeBox and is still listed in your eBay store. eBay item #{ebay.itemId}
          </div>
          <a href={ebay.url} style={{display: "inline-block", background: "#ffffff", color: "#b42318", fontWeight: 700,
            textDecoration: "none", borderRadius: "8px", padding: "10px 16px"}}>Open eBay listing #{ebay.itemId}</a>
        </div>
      ) : null}
      <Kicker>You made a sale</Kicker>
      <H1>{title} sold.</H1>
      <P>
        Nice one{seller.firstName ? `, ${seller.firstName}` : ""}. The money&apos;s
        cleared and your payout is on the way to your bank — here&apos;s the breakdown.
      </P>

      <Amount label="You'll receive" value={payout} sub="Deposited to your bank on Stripe's schedule" />

      <Receipt>
        <ReceiptRow label="Sale price" value={sale} />
        <ReceiptRow label={feeLabel} value={fee} negative />
        <ReceiptRow label="Your payout" value={payout} strong />
      </Receipt>

      <ProductRow
        imageUrl={listing.imageUrl}
        name={title}
        desc={buyerCity ? `Sold · ${buyerCity}` : "Sold"}
      />

      <NextStep>
        {shippoEnabled ? (
          <>
            <strong>Ship by {shipByDay || "the end of the 3rd business day"}.</strong> Your buyer already paid
            for shipping — print the prepaid label here at no cost to you, with
            the buyer&apos;s address filled in and tracking sent to them
            automatically. Late shipments hurt your rating and can trigger a
            refund.
          </>
        ) : (
          <>
            <strong>Ship by {shipByDay || "the end of the 3rd business day"}</strong> with any carrier (USPS,
            UPS, FedEx), then mark it shipped with the tracking number from your
            Sold tab. Late shipments hurt your rating and can trigger a refund.
          </>
        )}
      </NextStep>

      {box ? (
        <P>
          <strong>{box.line}</strong> The buyer paid shipping for this
          size and your label is made for it. Smaller is fine. Measure the
          packed box before you drop it off.
        </P>
      ) : null}

      <Button href={ctaHref}>{ctaLabel}</Button>
      <P muted>
        <a href="https://tools.usps.com/schedule-pickup-steps.htm">Schedule a free USPS pickup</a>{" "}
        for USPS labels. <a href="https://teeboxmarket.com/shipping/">How shipping works</a>
      </P>
      <P muted>
        A handwritten thank-you in the box is how repeat buyers happen — the
        sellers who treat each sale like a small business win the long game.
      </P>
    </Base>
  );
}

// The box the order was quoted with (orders since 2026-11-21 carry
// shippingParcelKey); older orders fall back to the listing.
function shipBoxFor(order, listing) {
  try {
    const SP = require("../../lib/shippingParcels");
    const key = order.shippingParcelKey ||
      (listing && listing.cat ? SP.parcelForListing(listing).key : null);
    const p = key ? SP.parcelForKey(key) : null;
    return p ? {name: SP.boxName(key), line: SP.maxBoxLine(p)} : null;
  } catch (_e) {
    return null;
  }
}

// "Friday, November 27": the end of the 3rd business day after the order.
function shipByFor(order) {
  try {
    const c = order.createdAt;
    const ms = c && c.toMillis ? c.toMillis() : (c && c.seconds ? c.seconds * 1000 : Date.now());
    const {date} = require("../../lib/shipBy").shipBy(ms);
    return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", {timeZone: "UTC", weekday: "long", month: "long", day: "numeric"});
  } catch (_e) {
    return "";
  }
}

function numOr(n) { return Number.isFinite(n) ? n : 0; }
function formatUsd(cents) {
  if (!Number.isFinite(cents)) return "—";
  return `$${(cents / 100).toFixed(2)}`;
}

module.exports = OrderPlacedSellerEbay;
module.exports.subject = (ctx) => (ctx.ebay ? `END THIS ON EBAY NOW: #${ctx.ebay.itemId} sold on TeeBox` :
  `You sold ${(ctx.listing && ctx.listing.title) || "an item"}`.slice(0, 50));
