/**
 * ShopifyDoubleSale — transactional. Sent when Shopify sync finds that an item
 * sold on TeeBox had already sold on the seller's Shopify store
 * (shopifyDoubleSales/{listingId}_{soldCount}).
 *
 * Two audiences ("seller", "ops") and four stages from one template:
 *   stage "detected" — at once: don't ship yet, TeeBox is re-checking Shopify.
 *   stage "refunded" — the second check confirmed it: the TeeBox order was
 *                      cancelled and the buyer paid back in full. Do not ship.
 *   stage "manual"   — TeeBox could not settle it automatically; a person will.
 *   stage "cleared"  — the second check found stock again: ship as normal.
 *
 * The item is identified by the TeeBox order id(s) and, on the Shopify side, by
 * the product as TeeBox imported it: product title, product id and variant SKU.
 * There is never a Shopify order id (the app has no order scope, by design).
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

const MANUAL_WHY = {
  over_order_cap: "the order is over the $500 automatic limit",
  over_daily_cap: "this shop already had 3 automatic refunds today",
  already_shipping: "the order already has a label, tracking or is past awaiting shipment",
  quantity_mismatch: "the order quantity does not match the units Shopify is short",
  no_paid_order: "no paid, unrefunded TeeBox order was found for the listing",
  not_live_order: "the newest order is not a live-mode order",
  disputed: "the order has a dispute",
  auto_refund_off: "automatic refunds are switched off",
  config_missing: "the sync settings could not be read",
  order_missing: "the order could not be read",
  refund_failed: "the refund did not go through",
  bad_amount: "the order amount could not be read",
};

function undoLine(undoState, n) {
  const u = n === 1 ? "the 1 unit" : `the ${n} units`;
  if (undoState === "done") return `We put back ${u} TeeBox had taken off your Shopify stock for this order, so Shopify shows the right count again.`;
  if (undoState === "failed") return `We could not put back ${u} TeeBox took off your Shopify stock for this order. Please add ${n} back in Shopify.`;
  return "";
}

function ShopifyDoubleSale({audience = "seller", stage = "detected", itemTitle = "", listingId = "", listingUrl = "", shopName = "", shopDomain = "",
  productTitle = "", variantTitle = "", sku = "", shopifyProductId = "", shopifyVariantId = "", shopifyProductUrl = "",
  shopifyOrdersUrl = "", orders = [], shortfallUnits = 1, shopifyAvailable = 0, detectedAt = "", incidentId = "", sellerId = "",
  orderId = "", amount = "", units = 1, undoState = "", undoUnits = 0, manualReason = "", paidBackBySeller = false}) {
  const shop = shopName || shopDomain || "your Shopify store";
  const item = itemTitle || productTitle || "this item";
  const list = Array.isArray(orders) ? orders : [];
  const short = Number(shortfallUnits) || 1;
  const product = {productTitle, variantTitle, shopifyProductId, shopifyVariantId, sku, shopifyProductUrl, item};
  const orderList = (empty) => (list.length ?
    list.map((o, i) => <React.Fragment key={o.orderId}>{i ? <br /> : null}{orderLine(o)}</React.Fragment>) : empty);
  const why = MANUAL_WHY[manualReason] || (manualReason ? String(manualReason).replace(/_/g, " ") : "Shopify could not be read a second time");
  const back = undoLine(undoState, Number(undoUnits) || Number(units) || 1);

  if (audience === "ops") {
    if (stage === "refunded") {
      return (
        <Base preview={`Double sale on ${item}: TeeBox order refunded ${amount}.`} category="transactional">
          <Kicker>Ops: double sale closed</Kicker>
          <H1>Double sale: TeeBox order refunded</H1>
          <P>
            <strong>{item}</strong> ({shop}) was still oversold on Shopify at the second check, so TeeBox order {orderId} was
            cancelled and the buyer refunded in full{amount ? <> ({amount})</> : null}
            {paidBackBySeller ? ". The seller had already refunded it themselves." : " automatically."} The listing is off sale and is not offered for relist.
          </P>
          <InfoBlock label="Shopify stock">
            {undoState === "done" ? `Put back ${undoUnits} unit(s) TeeBox had taken off.` : undoState === "failed" ?
              "Could NOT put the unit back. The seller was asked to add it in Shopify." : "Already at zero or above; nothing to put back."}
          </InfoBlock>
          <InfoBlock label="TeeBox listing">{item}<br />Listing {listingId}<br />Seller {sellerId}</InfoBlock>
          <P muted>Incident {incidentId}. The buyer got the refund email; the seller was told not to ship.</P>
        </Base>
      );
    }
    if (stage === "manual") {
      return (
        <Base preview={`Double sale on ${item}: NOT refunded, needs you.`} category="transactional">
          <Kicker>Ops: needs your decision</Kicker>
          <H1>Double sale: not refunded automatically</H1>
          <P>
            <strong>{item}</strong> ({shop}) sold on TeeBox and on Shopify. TeeBox did not refund it automatically because {why}.
            Nothing was cancelled or refunded.
          </P>
          <InfoBlock label="TeeBox order">{orderId || "See the orders for this listing."}</InfoBlock>
          <InfoBlock label="TeeBox listing">{item}<br />Listing {listingId}{listingUrl ? <> · {listingUrl}</> : null}<br />Seller {sellerId}</InfoBlock>
          <InfoBlock label={`Shopify product (${shopDomain || shop})`}><ShopifyProduct {...product} withLink /></InfoBlock>
          <NextStep>
            The seller was told not to ship and that TeeBox will write to them. Decide which sale stands; to cancel the TeeBox
            order, refund it in full from the admin refund tool. Incident {incidentId}.
          </NextStep>
        </Base>
      );
    }
    if (stage === "cleared") {
      return (
        <Base preview={`Double sale on ${item}: cleared, nothing refunded.`} category="transactional">
          <Kicker>Ops: double sale cleared</Kicker>
          <H1>Double sale: false alarm</H1>
          <P>
            At the second check {shop} had stock for <strong>{item}</strong> again, so nothing was cancelled or refunded.
            The seller was told to ship the TeeBox order as normal. Incident {incidentId}.
          </P>
        </Base>
      );
    }
    return (
      <Base preview={`Double sale on ${item} (${shop}). Re-checking Shopify.`} category="transactional">
        <Kicker>Ops alert</Kicker>
        <H1>Double sale: TeeBox and Shopify</H1>
        <P>
          <strong>{item}</strong> sold on TeeBox, but {shop} had only {Math.max(0, Number(shopifyAvailable) || 0)} left when TeeBox
          lowered its stock: {short} {short === 1 ? "unit was" : "units were"} sold twice. Nothing has been cancelled or refunded yet.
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
          TeeBox reads the seller's Shopify stock again in a few minutes. If it is still oversold, the TeeBox order is refunded
          in full automatically (orders up to $500, at most 3 a day per shop, nothing shipped); anything else comes to you to
          decide. You will get a second email either way{shopifyOrdersUrl ? <> ({shopifyOrdersUrl})</> : null}.
          Incident {incidentId}{detectedAt ? <>, found {detectedAt}</> : null}.
        </NextStep>
      </Base>
    );
  }

  if (stage === "refunded") {
    return (
      <Base preview={`${item}: the TeeBox order was cancelled. Please don't ship it.`} category="transactional">
        <Kicker>Order cancelled</Kicker>
        <H1>Don't ship this TeeBox order</H1>
        <P>
          <strong>{item}</strong> had already sold in your Shopify store {shop}, so {paidBackBySeller ? "the TeeBox order was refunded" :
            "TeeBox cancelled the TeeBox order and refunded the buyer in full"}{amount ? <> ({amount})</> : null}.
          Please do not ship the TeeBox order. The sale was reversed in full, so you owe nothing for it.
        </P>
        {orderId ? <InfoBlock label="Cancelled TeeBox order">{orderId}</InfoBlock> : null}
        <InfoBlock label="The product in your Shopify store"><ShopifyProduct {...product} withLink={false} /></InfoBlock>
        <NextStep>
          {back ? <>{back} </> : null}Your TeeBox listing for this item is now off sale. Add stock in Shopify and it can be listed on TeeBox again.
        </NextStep>
        <P muted>Questions? Write to support@teeboxmarket.com.</P>
      </Base>
    );
  }
  if (stage === "manual") {
    return (
      <Base preview={`${item} sold twice. Please don't ship yet; TeeBox will write to you.`} category="transactional">
        <Kicker>Action needed</Kicker>
        <H1>Please keep holding this order</H1>
        <P>
          <strong>{item}</strong> sold on TeeBox and in your Shopify store {shop}, and TeeBox could not settle it automatically.
          Please don't ship the TeeBox order yet. TeeBox support will write to you shortly; you can also reply to this email and
          tell us which sale you can fill.
        </P>
        {orderId ? <InfoBlock label="Your TeeBox order">{orderId}</InfoBlock> : null}
        <InfoBlock label="The product in your Shopify store"><ShopifyProduct {...product} withLink={false} /></InfoBlock>
        <P muted>Nothing has been cancelled or refunded. Questions? Write to support@teeboxmarket.com.</P>
      </Base>
    );
  }
  if (stage === "cleared") {
    return (
      <Base preview={`${item}: all clear. Ship the TeeBox order as normal.`} category="transactional">
        <Kicker>All clear</Kicker>
        <H1>You can ship this order</H1>
        <P>
          We checked your Shopify store {shop} again and it has stock for <strong>{item}</strong>, so the TeeBox order stands.
          Please ship it as normal. Nothing was cancelled or refunded.
        </P>
        <P muted>Questions? Write to support@teeboxmarket.com.</P>
      </Base>
    );
  }
  return (
    <Base preview={`${item} may have sold twice. Please don't ship yet.`} category="transactional">
      <Kicker>Action needed</Kicker>
      <H1>This item may have sold twice</H1>
      <P>
        <strong>{item}</strong> sold on TeeBox, but your Shopify store {shop} had already sold {short === 1 ? "it" : `${short} of them`}.
        Your Shopify stock is linked to this TeeBox listing, and there {short === 1 ? "wasn't one left" : "weren't enough left"} for both orders.
      </P>
      <InfoBlock label="Your TeeBox order">
        {orderList("Your TeeBox order will show in your sales.")}
      </InfoBlock>
      <InfoBlock label="The product in your Shopify store">
        <ShopifyProduct {...product} withLink={false} />
      </InfoBlock>
      <NextStep>
        Please don't ship the TeeBox order yet. TeeBox checks your Shopify stock again in a few minutes. If the item is still
        sold out there, TeeBox cancels the TeeBox order and refunds the buyer in full, and you don't need to do anything. If you
        can fill both orders, add the stock in Shopify now. Nothing has been cancelled or refunded yet, and we'll email you again either way.
      </NextStep>
      {shopifyProductUrl ? <Button href={shopifyProductUrl}>Open the product in Shopify</Button> : null}
      <P muted>Questions? Write to support@teeboxmarket.com.</P>
    </Base>
  );
}

module.exports = ShopifyDoubleSale;
module.exports.subject = (ctx = {}) => {
  const stage = ctx.stage || "detected";
  if (ctx.audience === "ops") {
    const head = stage === "refunded" ? "Double sale refunded" : stage === "manual" ? "Double sale NEEDS YOU" : stage === "cleared" ?
      "Double sale cleared" : "Double sale";
    return `${head}: ${String(ctx.itemTitle || ctx.productTitle || "Shopify item")}`.slice(0, 50);
  }
  if (stage === "refunded") return "TeeBox order cancelled: please don't ship it";
  if (stage === "manual") return "Action needed: please keep holding this order";
  if (stage === "cleared") return "All clear: you can ship your TeeBox order";
  return "Action needed: an item may have sold twice";
};
