/**
 * StillAvailable (2026-11-15) — marketing, category weeklyDigest.
 * version "viewed": items the user looked at that are still active.
 * version "new":    6-8 strong listings new on TeeBox this week.
 * Items come from functions/lib/stillAvailableEmail.js (already filtered:
 * active only, never the user's own, our storage images only).
 * Not wired to any trigger; sent only by scripts/still-available-email.cjs.
 */
const React = require("react");
const {Base, Button, H1, P, Kicker, ProductRow} = require("../layout/Base");
const {Link} = require("@react-email/components");

function StillAvailable({user = {}, version = "new", items = [], preview}) {
  const viewed = version === "viewed";
  return (
    <Base preview={preview} uid={user.uid} category="weeklyDigest">
      <Kicker>{viewed ? "Items you looked at" : "New this week"}</Kicker>
      <H1>{viewed ? "Still on the rack" : "New on TeeBox this week"}</H1>
      <P>
        {viewed ?
          "These haven't sold yet. One-of-a-kind gear from other golfers goes fast, so take another look while it's here." :
          "Fresh gear listed by golfers this week. Every item is one of a kind."}
      </P>
      {items.map((it) => (
        <Link key={it.id} href={it.url} style={{textDecoration: "none", color: "inherit"}}>
          <ProductRow imageUrl={it.imageUrl} name={it.title} price={it.price} />
        </Link>
      ))}
      <Button href={viewed ?
        "https://teeboxmarket.com/?utm_source=email&utm_medium=email&utm_campaign=still_available" :
        "https://teeboxmarket.com/?utm_source=email&utm_medium=email&utm_campaign=new_this_week"}>
        {viewed ? "See what's new too" : "Browse the marketplace"}
      </Button>
    </Base>
  );
}

module.exports = StillAvailable;
