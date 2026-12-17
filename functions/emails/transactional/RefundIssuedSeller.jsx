/** An admin refunded one of the seller's orders (2026-12-17). Never sent for the seller's own refunds. */
const React = require("react");
const {Base, Button, H1, P, Receipt, ReceiptRow} = require("../layout/Base");

function RefundIssuedSeller({order = {}, seller = {}, listing = {}, refund = {}}) {
  const title = listing.title || "your item";
  const full = refund.fullRefund !== false;
  const live = listing.status === "active" || listing.status === "pending";
  const shipped = require("../../lib/refundRelist").mayHaveShipped(order);
  const status = !full ? null : live ? "Your listing is back on sale." :
    listing.status === "hidden" ? "Your listing is on hold. Open your shop to see what it needs." :
      shipped ? "Your listing is off sale because a label was made. Reply to this email if you have the item and want it back on sale." : "Your listing is off sale.";
  return (
    <Base preview={`We refunded the buyer for ${title}. Nothing for you to do.`} uid={seller.uid} category="transactional">
      <H1>{full ? "Your sale was refunded" : "Part of your sale was refunded"}</H1>
      <P>TeeBox refunded the buyer for <strong>{title}</strong>. You don&apos;t need to do anything{full && !shipped ? ", and please don't ship it" : ""}.</P>
      <Receipt>
        <ReceiptRow label="Order" value={String(order.id || "").slice(-8).toUpperCase()} />
        <ReceiptRow label="Refunded to buyer" value={usd(refund.amountCents)} strong />
      </Receipt>
      {full ? <P>The payout for this sale goes back to the buyer, and you aren&apos;t charged a fee.</P> : null}
      {status ? <P><strong>{status}</strong></P> : null}
      <Button href={`https://teeboxmarket.com/orders/${order.id || ""}`}>View order</Button>
      <P muted>Questions? Reply to this email.</P>
    </Base>
  );
}
const usd = (c) => Number.isFinite(c) ? `$${(c / 100).toFixed(2)}` : "—";

module.exports = RefundIssuedSeller;
module.exports.subject = ({refund = {}} = {}) => refund.fullRefund === false ? "Part of your sale was refunded" : "Your sale was refunded";
