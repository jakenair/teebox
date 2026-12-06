/**
 * ShopifyDoubleSale — transactional, ALERT ONLY. Sent once per incident when
 * Shopify sync finds that an item sold on TeeBox had already sold on the
 * seller's Shopify store (shopifyDoubleSales/{listingId}_{soldCount}).
 *
 * Two audiences from one template:
 *   audience "seller" — the seller: don't ship yet, check Shopify, reply.
 *   audience "ops"    — the founder ops address: both sides and what to do.
 *
 * Nothing is cancelled or refunded automatically. The item is identified by
 * the TeeBox order id(s) and, on the Shopify side, by the product as TeeBox
 * imported it: product title, product id and variant SKU. There is never a
 * Shopify order id (the app has no order scope, by design).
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

/** The Shopify product block: title (and variant), product id, SKU. */
function ShopifyProduct({productTitle, variantTitle, shopifyProductId, shopifyVariantId, sku, shopifyProductUrl, item, withLink}) {
  return (
    <>
      {productTitle || item}{variantTitle ? <> ({variantTitle})</> : null}<br />
      Product ID {shopifyProductId || "not recorded"}{shopifyVariantId ? <> · Variant ID {shopifyVariantId}</> : null}<br />
      SKU {sku || "none set in Shopify"}
      {withLink && shopifyProductUrl ? <><br />{shopifyProductUrl}</> : null}
    </>
  );
}

function ShopifyDoubleSale({audience = "seller", itemTitle = "", listingId = "", listingUrl = "", shopName = "", shopDomain = "",
  productTitle = "", variantTitle = "", sku = "", shopifyProductId = "", shopifyVariantId = "", shopifyProductUrl = "",
  shopifyOrdersUrl = "", orders = [], shortfallUnits = 1, shopifyAvailable = 0, detectedAt = "", incidentId = "", sellerId = ""}) {
  const shop = shopName || shopDomain || "your Shopify store";
  const item = itemTitle || productTitle || "this item";
  const list = Array.isArray(orders) ? orders : [];
  const units = Number(shortfallUnits) || 1;
  const product = {productTitle, variantTitle, shopifyProductId, shopifyVariantId, sku, shopifyProductUrl, item};
  const orderList = (empty) => (list.length ?
    list.map((o, i) => <React.Fragment key={o.orderId}>{i ? <br /> : null}{orderLine(o)}</React.Fragment>) : empty);
  if (audience === "ops") {
    return (
      <Base preview={`Double sale on ${item} (${shop}). Nothing was refunded.`} category="transactional">
        <Kicker>Ops alert</Kicker>
        <H1>Double sale: TeeBox and Shopify</H1>
        <P>
          <strong>{item}</strong> sold on TeeBox, but {shop} had only {Math.max(0, Number(shopifyAvailable) || 0)} left when TeeBox
          lowered its stock: {units} {units === 1 ? "unit was" : "units were"} sold twice. Nothing was cancelled or refunded.
        </P>
        <InfoBlock label="TeeBox order (newest first)">
          {orderList("No TeeBox order found for this listing yet. Check the orders collection by listing id.")}
        </InfoBlock>
        <InfoBlock label="TeeBox listing">
          {item}<br />Listing {listingId}{listingUrl ? <> · {listingUrl}</> : null}<br />Seller {sellerId}
        </InfoBlock>
        <InfoBlock label={`Shopify product (${shopDomain || shop})`}>
          <ShopifyProduct {...product} withLink />
        </InfoBlock>
        <NextStep>
          1. Ask the seller which sale stands (they were emailed and told not to ship yet). 2. If the TeeBox order is cancelled,
          refund it from the admin refund tool (full refund). Nothing here refunds automatically. 3. If the TeeBox order already
          shipped, the seller cancels their Shopify sale of this product instead{shopifyOrdersUrl ? <> ({shopifyOrdersUrl})</> : null}.
          Incident {incidentId}{detectedAt ? <>, found {detectedAt}</> : null}.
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
        {orderList("Your TeeBox order will show in your sales.")}
      </InfoBlock>
      <InfoBlock label="The product in your Shopify store">
        <ShopifyProduct {...product} withLink={false} />
      </InfoBlock>
      <NextStep>
        Please don't ship the TeeBox order yet. In Shopify, check your recent orders for this product, then reply to this email and
        tell us which sale you can fill. If you can't fill the TeeBox order, TeeBox will cancel it and refund the buyer in full.
        Nothing has been cancelled or refunded yet.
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
