const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");

/**
 * LIST-FIRST auto-hide: this seller's listings have been live for `days`
 * (8 since 2026-11-30) without payouts set up, so the
 * hideUnonboardedListings sweep hid them from the feed (status 'hidden' —
 * NOT deleted). Finishing Stripe relists them automatically. One email per
 * seller per sweep.
 */
function SellerListingsHidden({user = {}, listings = [], appUrl, setupUrl, days = 8}) {
  const setup = setupUrl || `${appUrl || "https://teeboxmarket.com"}/?payouts=setup`;
  const n = listings.length;
  const shown = listings.slice(0, 5);
  return (
    <Base preview={n === 1 ? "Your listing is paused until payouts are set up." : `${n} listings paused until payouts are set up.`}
      uid={user.uid} category="transactional">
      <H1>{n === 1 ? "Your listing is paused" : `${n} listings are paused`}</H1>
      <P>
        {n === 1 ? "Your listing was" : "Your listings were"} live on TeeBox for {days} days
        without payout setup, so buyers could see {n === 1 ? "it" : "them"} but
        couldn’t pay. We’ve hidden {n === 1 ? "it" : "them"} until you finish.
        Nothing is deleted. Your photos and details are all saved.
      </P>
      {shown.map((l) => (
        <P key={l.id}>• <strong>{l.title}</strong></P>
      ))}
      {n > shown.length ? <P muted>…and {n - shown.length} more.</P> : null}
      <P>
        Set up payouts and {n === 1 ? "it comes" : "they come"} back on
        {n === 1 ? " its" : " their"} own.
      </P>
      <P>
        Stripe will ask for your name, address, date of birth, the last 4 of
        your SSN and a bank account. It takes about 3 minutes. Buyers pay
        through TeeBox and Stripe sends the money to your bank. Nothing is
        charged to you.
      </P>
      <Button href={setup}>Set up payouts</Button>
    </Base>
  );
}

module.exports = SellerListingsHidden;
module.exports.subject = (ctx) => {
  const n = (ctx && ctx.listings && ctx.listings.length) || 1;
  return n === 1 ? "Your listing is paused — finish setup to relist"
    : `${n} listings paused — finish setup to relist`;
};
