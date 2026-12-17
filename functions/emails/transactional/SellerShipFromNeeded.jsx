const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");

/**
 * A club or bag is off sale because its seller has no ship-from address
 * (lib/shipFromHold). Sent once per hold; saving the address publishes it.
 */
function SellerShipFromNeeded({user = {}, listings = [], shipFromUrl}) {
  const n = listings.length;
  const one = n === 1;
  const shown = listings.slice(0, 5);
  return (
    <Base preview={`Add it and ${one ? "your listing goes" : "your listings go"} back on sale automatically.`}
      uid={user.uid} category="transactional">
      <H1>{one ? "Your listing needs a ship-from address" : `${n} listings need a ship-from address`}</H1>
      <P>
        Shipping for clubs and bags is priced from where you send them. Without
        an address, buyers can’t check out, so {one ? "this listing is" : "these listings are"} off
        sale for now. Nothing is deleted.
      </P>
      {shown.map((l) => (
        <P key={l.id}>• <strong>{l.title}</strong></P>
      ))}
      {n > shown.length ? <P muted>…and {n - shown.length} more.</P> : null}
      <P>
        Add the address and {one ? "it goes" : "they go"} back on sale
        automatically, within 30 minutes.
      </P>
      <Button href={shipFromUrl || "https://teeboxmarket.com/ship-from/"}>Add ship-from address</Button>
    </Base>
  );
}

module.exports = SellerShipFromNeeded;
module.exports.subject = (ctx) => {
  const n = (ctx && ctx.listings && ctx.listings.length) || 1;
  return n === 1 ? "Your listing needs a ship-from address" : `${n} listings need a ship-from address`;
};
