/**
 * ShopifyConnected — transactional. Sent to the seller when their Shopify shop
 * is connected to their TeeBox account (the claim step), so a connection they
 * didn't make is noticed.
 */
const React = require("react");
const {Base, Button, H1, P, Kicker} = require("../layout/Base");

function ShopifyConnected({shopName = "", shopDomain = ""}) {
  const shop = shopName || shopDomain || "Your Shopify shop";
  return (
    <Base preview={`${shop} is connected to your TeeBox account.`} category="transactional">
      <Kicker>Account security</Kicker>
      <H1>Shopify was connected</H1>
      <P>
        <strong>{shop}</strong>{shopName && shopDomain ? ` (${shopDomain})` : ""} is now connected to your
        TeeBox account. TeeBox can read its products, prices, photos and stock, and lowers your Shopify
        stock when an item sells on TeeBox. Nothing is listed until you review the items and choose
        which to publish.
      </P>
      <P>
        TeeBox can't see your Shopify orders or customers, and can't change your Shopify products or prices.
      </P>
      <P>
        If this wasn't you, disconnect it now and change your password.
      </P>
      <Button href="https://teeboxmarket.com/settings/tools/">See connected tools</Button>
    </Base>
  );
}

module.exports = ShopifyConnected;
module.exports.subject = () => "Shopify was connected to your TeeBox account";
