/**
 * ShopifyDisconnected — transactional. Sent when the seller's Shopify shop is
 * disconnected from TeeBox: by the seller on Connected tools, or because the
 * TeeBox app was removed in Shopify (`how: "uninstalled"`). Says what happens
 * to listings made from Shopify (`listings`: "end" or "keep"; `live` = how many).
 */
const React = require("react");
const {Base, Button, H1, P, Kicker} = require("../layout/Base");

function listingsLine(listings, live) {
  if (!live) return "No TeeBox listings were made from this shop.";
  const one = live === 1;
  const n = one ? "Your 1 listing" : `Your ${live} listings`;
  if (listings === "end") {
    return `${n} made from Shopify will come off TeeBox within about 15 minutes. ` +
      `If a buyer is checking out, ${one ? "it comes" : "that listing comes"} off once the checkout ends.`;
  }
  return `${n} made from Shopify ${one ? "stays" : "stay"} on TeeBox, but no longer ${one ? "follows" : "follow"} Shopify. ` +
    `Update ${one ? "its" : "their"} price and stock in TeeBox yourself, and end ${one ? "it" : "them"} in TeeBox if ${one ? "it sells" : "they sell"} somewhere else.`;
}

function ShopifyDisconnected({shopName = "", shopDomain = "", how = "seller", listings = "keep", live = 0}) {
  const shop = shopName || shopDomain || "Your Shopify shop";
  return (
    <Base preview={`${shop} is no longer connected to TeeBox.`} category="transactional">
      <Kicker>Account security</Kicker>
      <H1>Shopify was disconnected</H1>
      <P>
        {how === "uninstalled" ?
          <>The TeeBox app was removed from <strong>{shop}</strong> in Shopify, so TeeBox can no longer read
            or change anything there.</> :
          <>You disconnected <strong>{shop}</strong>. TeeBox can no longer read or change anything in your
            Shopify shop.</>}
      </P>
      <P>{listingsLine(listings, Number(live) || 0)}</P>
      <P>
        If you didn't do this, change your password now.
      </P>
      <Button href="https://teeboxmarket.com/settings/tools/">See connected tools</Button>
    </Base>
  );
}

module.exports = ShopifyDisconnected;
module.exports.listingsLine = listingsLine;
module.exports.subject = () => "Shopify was disconnected from your TeeBox account";
