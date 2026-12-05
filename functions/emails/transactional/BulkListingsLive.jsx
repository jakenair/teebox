const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");

/**
 * ONE "N listings are live" email per CSV bulk upload (2026-12-05), sent by
 * onBulkUploadLive (bulkListings.js) once every row of the upload has been
 * processed. Replaces the per-listing ListingLive email for bulk listings.
 *
 * ctx: {user, count, shopUrl, appUrl}
 */
function BulkListingsLive({user = {}, count = 0, shopUrl, appUrl}) {
  const base = appUrl || "https://teeboxmarket.com";
  const n = Number(count) || 0;
  const url = shopUrl || base;
  const what = n === 1 ? "1 listing from your upload is" : `${n} listings from your upload are`;
  return (
    <Base
      preview={`${what} live on TeeBox.`}
      uid={user.uid}
      category="transactional"
    >
      <H1>{n === 1 ? "1 listing is live" : `${n} listings are live`}</H1>
      <P>
        Your bulk upload is done. {what} now live on TeeBox and visible to
        buyers across the marketplace.
      </P>
      <Button href={url}>View your shop</Button>
      <P muted>
        We'll email you the moment someone buys one, sends an offer, or asks
        a question.
      </P>
    </Base>
  );
}

module.exports = BulkListingsLive;
module.exports.subject = (ctx) => {
  const n = Number(ctx && ctx.count) || 0;
  return n === 1 ? "1 listing is live on TeeBox" : `${n} listings are live on TeeBox`;
};
