const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");

/**
 * "Your listing is live" confirmation to the seller, fired by the
 * onListingLive Firestore trigger in ./securityEmailTriggers.js after
 * a listings/{id} document is created with status="active".
 *
 * Distinct from any moderation flow — this is the seller's receipt that
 * their item is now publicly browsable. Idempotent via
 * listings/{id}.listingLiveEmailedAt timestamp.
 */
function ListingLive({user = {}, listing = {}, appUrl, payoutsReady = true, setupUrl, moreCount = 0, hideDate}) {
  const base = appUrl || "https://teeboxmarket.com";
  const title = listing.title || "your item";
  const ask = Number(listing.ask) || 0;
  const price = ask > 0 ? `$${ask.toLocaleString()}` : "";
  const listingUrl = listing.id ? `${base}/listing/${listing.id}` : base;
  const setup = setupUrl || `${base}/?payouts=setup`;
  if (!payoutsReady) {
    // LIST-FIRST nudge (a): listing is live but the seller hasn't finished
    // Stripe, so buyers see "Seller is finishing setup" instead of Buy.
    // 2026-11-30: hidden after the time limit, back on its own; `hideDate`
    // ("Dec 9") names the day when the caller knows it.
    return (
      <Base
        preview={`Your listing "${title}" is live — set up payouts so buyers can purchase.`}
        uid={user.uid}
        category="transactional"
      >
        <H1>Your listing is live</H1>
        <P>
          <strong>{title}</strong>{price ? ` — ${price}` : ""} is now on TeeBox
          and buyers can see it. They can’t check out until you set up
          payouts. Until then they see “Seller is finishing setup” where the
          Buy button goes, and we’ll tell you when a buyer is waiting.
        </P>
        <P>
          {hideDate
            ? `If payouts aren't set up by ${hideDate}, we'll hide the listing until you finish.`
            : "A listing without payout setup is hidden after 8 days."}
          {" "}It comes back on its own when you do.
        </P>
        <P>
          Stripe will ask for your name, address, date of birth, the last 4 of
          your SSN and a bank account. It takes about 3 minutes. Buyers pay
          through TeeBox and Stripe sends the money to your bank. Nothing is
          charged to you.
        </P>
        <Button href={setup}>Set up payouts</Button>
        <P muted><a href={listingUrl}>View your listing</a></P>
      </Base>
    );
  }
  return (
    <Base
      preview={`Your listing "${title}" is live on TeeBox.`}
      uid={user.uid}
      category="transactional"
    >
      <H1>Your listing is live</H1>
      <P>
        <strong>{title}</strong>{price ? ` — ${price}` : ""} is now live on
        TeeBox and visible to buyers across the marketplace.
        {Number(moreCount) > 0 ? ` ${Number(moreCount)} more of your listings went live with it.` : ""}
      </P>
      <Button href={listingUrl}>View your listing</Button>
      <P muted>
        We'll email you the moment someone buys it, sends an offer, or
        asks a question. Pro tip: respond within an hour to lift your
        seller rank.
      </P>
    </Base>
  );
}

module.exports = ListingLive;
module.exports.subject = (ctx) => {
  const t = ctx && ctx.listing && ctx.listing.title;
  const short = t ? `"${String(t).slice(0, 30)}"` : "";
  if (ctx && ctx.payoutsReady === false) {
    return `Your listing ${short} is live — set up payouts to sell it`.replace("  ", " ");
  }
  return t ? `Your listing ${short} is live` : "Your listing is live";
};
