const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");

// Standard payout paragraph for seller emails (2026-11-30).
const PAYOUT_PARAGRAPH = "Stripe will ask for your name, address, date of birth, the last 4 of your SSN " +
  "and a bank account. It takes about 3 minutes. Buyers pay through TeeBox and Stripe sends the money " +
  "to your bank. Nothing is charged to you.";

/**
 * LIST-FIRST nudge (b): a buyer tapped "Seller is finishing setup — tap to
 * get notified" on one of this seller's listings, or (2026-11-30) reached
 * checkout on one and was refused. Sent by listFirstCore.recordInterestAndNudge
 * with the push, deduped to one per listing per 6h. `acceptedAmount` = the
 * seller accepted an offer before setting up payouts. The CTA mints a FRESH
 * Stripe account link on arrival.
 */
function SellerBuyerInterest({user = {}, listing = {}, interestCount = 1, appUrl, setupUrl, acceptedAmount}) {
  const title = listing.title || "your item";
  const setup = setupUrl || `${appUrl || "https://teeboxmarket.com"}/?payouts=setup`;
  const n = Number(interestCount) || 1;
  const accepted = Number(acceptedAmount) > 0 ? `$${Number(acceptedAmount).toLocaleString("en-US")}` : "";
  if (accepted) {
    return (
      <Base preview={`You accepted ${accepted} for your ${title}. Set up payouts so the buyer can pay.`}
        uid={user.uid} category="transactional">
        <H1>You accepted {accepted} for your {title}</H1>
        <P>
          The buyer is waiting to pay <strong>{accepted}</strong> for{" "}
          <strong>{title}</strong>. They can’t check out until you set up
          payouts. We’ll tell them the moment they can.
        </P>
        <P>{PAYOUT_PARAGRAPH}</P>
        <Button href={setup}>Set up payouts</Button>
      </Base>
    );
  }
  return (
    <Base preview={`Someone wants your ${title}.`} uid={user.uid} category="transactional">
      <H1>Someone wants your {title}</H1>
      <P>
        A buyer on TeeBox just asked to be told when <strong>{title}</strong> can
        be bought{n > 1 ? ` — ${n} buyers are waiting now` : ""}. Right now they can’t
        check out, because your payout setup isn’t finished.
      </P>
      <P>
        Finish it and we’ll tell {n > 1 ? "them" : "that buyer"} the moment
        the listing can be bought.
      </P>
      <P>{PAYOUT_PARAGRAPH}</P>
      <Button href={setup}>Set up payouts</Button>
    </Base>
  );
}

module.exports = SellerBuyerInterest;
module.exports.subject = (ctx) => {
  const t = ctx && ctx.listing && ctx.listing.title;
  if (ctx && Number(ctx.acceptedAmount) > 0) {
    return `You accepted $${Number(ctx.acceptedAmount).toLocaleString("en-US")} for your ${t ? String(t).slice(0, 40) : "listing"}`;
  }
  return t ? `Someone wants your ${String(t).slice(0, 40)}` : "Someone wants your listing";
};
