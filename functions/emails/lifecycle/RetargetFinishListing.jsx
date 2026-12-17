/**
 * RetargetFinishListing — Flow B, ~24h after a listing was started but not
 * published. Producer: functions/retargetingEmails.js. "Started" =
 * listingStarts/{uid} (recordListingStart, fired by the sell modal) or an
 * aiDraftLogs Caddie call. Drafts live only in the browser that started them
 * (localStorage teebox-sell-draft-v1, text fields only), so this email does
 * NOT promise the draft is saved (founder update 2026-11-10).
 * Copy: founder-supplied 2026-11-10, verbatim.
 */
const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");

function itemName(title) {
  return title ? `your ${title}` : "your listing";
}

function RetargetFinishListing({user = {}, title = null,
  sellUrl = "https://teeboxmarket.com/?view=sell"}) {
  return (
    <Base
      preview="You're almost there. Pick up where you left off."
      uid={user.uid}
      category="retargeting"
    >
      <H1>Almost on the tee.</H1>
      <P>
        {title ? <>You started listing <strong>{itemName(title)}</strong></> :
          "You started a listing"}{" "}
        but didn&apos;t publish it. Finishing takes about a minute, and Caddie
        can fill in the specs and price for you.
      </P>
      <Button href={sellUrl}>Finish my listing</Button>
    </Base>
  );
}

module.exports = RetargetFinishListing;
module.exports.subject = (ctx) => {
  const raw = String((ctx && ctx.title) || "").trim();
  let t = raw;
  if (raw.length > 44) {
    const cut = raw.slice(0, 43);
    const sp = cut.lastIndexOf(" ");
    t = (sp > 26 ? cut.slice(0, sp) : cut).trimEnd() + "…";
  }
  return t ? `Your ${t} is one tap from live` : "Your listing is one tap from live";
};
module.exports.preview = () => "You're almost there. Pick up where you left off.";
