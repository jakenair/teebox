/**
 * ShopifyDoubleSale — transactional, ALERT ONLY. Sent once per incident when
 * Shopify sync finds that an item sold on TeeBox had already sold on the
 * seller's Shopify store (shopifyDoubleSales/{listingId}_{soldCount}).
 *
 * Two audiences from one template:
 *   audience "seller" — the seller: don't ship yet, check Shopify, reply.
 *   audience "ops"    — the founder ops address: both orders and what to do.
 *
 * Nothing is cancelled or refunded automatically. The TeeBox order ids are
 * listed; the Shopify order is not visible to TeeBox (the app has no order
 * access), so the email says where to find it in Shopify admin.
 */
const React = require("react");
const {Base, Button, H1, P, Kicker, InfoBlock, NextStep} = require("../layout/Base");

function orderLine(o) {
  const bits = [o.orderId];
  if (o.quantity) bits.push(`qty ${o.quantity}`);
  if (o.amount) bits.push(o.amount);
  if (o.when) bits.push(o.when);
  if (o.state) bits.push(o.state);
  return bits.join(" · ");
}

function ShopifyDoubleSale({audience = "seller", itemTitle = "", listingId = "", listingUrl = "", shopName = "", shopDomain = "",
  productTitle = "", sku = "", shopifyProductUrl = "", shopifyOrdersUrl = "", orders = [], shortfallUnits = 1, shopifyAvailable = 0,
  detectedAt = "", incidentId = "", sellerId = ""}) {
  const shop = shopName || shopDomain || "your Shopify store";
  const item = itemTitle || productTitle || "this item";
  const list = Array.isArray(orders) ? orders : [];
  const units = Number(shortfallUnits) || 1;
  const shopifyLine = <>Not visible to TeeBox (the TeeBox app can't read Shopify orders). In Shopify admin, open Orders and look for the most
    recent order for <strong>{productTitle || item}</strong>{sku ? <> (SKU {sku})</> : null}.</>;
  if (audience === "ops") {
    return (
      <Base preview={`Double sale on ${item} (${shop}). Nothing was refunded.`} category="transactional">
        <Kicker>Ops alert</Kicker>
        <H1>Double sale: TeeBox and Shopify</H1>
        <P>
          <strong>{item}</strong> sold on TeeBox, but {shop} had only {Math.max(0, Number(shopifyAvailable) || 0)} left when TeeBox
          lowered its stock: {units} {units === 1 ? "unit was" : "units were"} sold twice. Nothing was cancelled or refunded.
        </P>
        <InfoBlock label="Item">
          {item}<br />Listing {listingId}{listingUrl ? <> · {listingUrl}</> : null}<br />Seller {sellerId}<br />
          Shop {shopDomain}{sku ? <> · SKU {sku}</> : null}
        </InfoBlock>
        <InfoBlock label="TeeBox order (newest first)">
          {list.length ? list.map((o, i) => <React.Fragment key={o.orderId}>{i ? <br /> : null}{orderLine(o)}</React.Fragment>) :
            "No TeeBox order found for this listing yet. Check the orders collection by listing id."}
        </InfoBlock>
        <InfoBlock label="Shopify order">
          {shopifyLine}{shopifyOrdersUrl ? <><br />{shopifyOrdersUrl}</> : null}
        </InfoBlock>
        <NextStep>
          1. Ask the seller which sale stands (they were emailed and told not to ship yet). 2. If the TeeBox order is cancelled,
          refund it from the admin refund tool (full refund). Nothing here refunds automatically. 3. If the TeeBox order already
          shipped, the seller cancels the Shopify order instead. Incident {incidentId}{detectedAt ? <>, found {detectedAt}</> : null}.
        </NextStep>
      </Base>
    );
  }
  return (
    <Base preview={`${item} may have sold twice. Please don't ship yet.`} category="transactional">
      <Kicker>Action needed</Kicker>
      <H1>This item may have sold twice</H1>
      <P>
        <strong>{item}</strong> sold on TeeBox, but your Shopify store {shop} had already sold {units === 1 ? "it" : `${units} of them`}.
        Your Shopify stock is linked to this TeeBox listing, and there {units === 1 ? "wasn't one left" : "weren't enough left"} for both orders.
      </P>
      <InfoBlock label="Your TeeBox order">
        {list.length ? list.map((o, i) => <React.Fragment key={o.orderId}>{i ? <br /> : null}{orderLine(o)}</React.Fragment>) :
          "Your TeeBox order will show in your sales."}
      </InfoBlock>
      <InfoBlock label="Your Shopify order">{shopifyLine}</InfoBlock>
      <NextStep>
        Please don't ship the TeeBox order yet. Check your Shopify orders, then reply to this email and tell us which sale you can
        fill. If you can't fill the TeeBox order, TeeBox will cancel it and refund the buyer in full. Nothing has been cancelled or
        refunded yet.
      </NextStep>
      {shopifyProductUrl ? <Button href={shopifyProductUrl}>Open the product in Shopify</Button> : null}
      <P muted>Questions? Write to support@teeboxmarket.com.</P>
    </Base>
  );
}

module.exports = ShopifyDoubleSale;
module.exports.subject = (ctx = {}) => (ctx.audience === "ops" ?
  `Double sale: ${String(ctx.itemTitle || ctx.productTitle || "Shopify item")}`.slice(0, 50) :
  "Action needed: an item may have sold twice");
