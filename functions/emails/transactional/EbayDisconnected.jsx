/**
 * EbayDisconnected — transactional. Sent when an eBay store is disconnected
 * (by the seller, or because eBay withdrew the permission).
 */
const React = require("react");
const {Base, Button, H1, P, Kicker} = require("../layout/Base");

function EbayDisconnected({username = "", how = "seller"}) {
  const store = username || "Your eBay store";
  return (
    <Base preview={`${store} is no longer connected to TeeBox.`} category="transactional">
      <Kicker>Connected tools</Kicker>
      <H1>eBay was disconnected</H1>
      <P>
        {how === "ebay" ? <>eBay told us TeeBox no longer has permission to read <strong>{store}</strong>.</> : <><strong>{store}</strong> is no longer connected to your TeeBox account.</>}
        {" "}Your synced TeeBox listings are coming down. Orders already paid are not affected.
      </P>
      <Button href="https://teeboxmarket.com/settings/tools/">See connected tools</Button>
    </Base>
  );
}

module.exports = EbayDisconnected;
module.exports.subject = () => "eBay was disconnected from your TeeBox account";
