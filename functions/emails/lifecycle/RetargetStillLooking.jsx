/**
 * RetargetStillLooking — Flow C, ~24h after a signed-in user viewed or liked
 * a listing and didn't buy it. Producer: functions/retargetingEmails.js.
 *
 * variant "active": the listing card (photo, title, price, condition, Buy
 *   Now) + "You might also like" (2-3 similar live listings).
 * variant "sold":   only when the planner found >= 2 similar listings; the
 *   listing is never shown as buyable.
 * Copy: founder-supplied 2026-11-10, verbatim (the C-sold lines are ours —
 * the founder supplied only "It sold, but here are a few like it").
 * Buy Now links to the listing page (no direct checkout link).
 * `watchers` ("N golfers are watching", N >= 3, recipient's own like
 * excluded) folds in the old InterestHeatingUp email
 * (feat/listing-interest-emails), which this supersedes.
 */
const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");
const {Section, Row, Column, Img, Text, Link} = require("@react-email/components");

const INK = "#17241c";
const MOSS = "#66716a";
const HAIR = "#ecebe3";
const GOLD = "#b7871a";
const SERIF = "'Playfair Display', Georgia, 'Times New Roman', serif";
const SANS = "'DM Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

// Trim to `max` chars on a word boundary (subjects + preview + grid cells).
function shortTitle(t, max = 48) {
  const s = String(t || "").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd() + "…";
}

function HeroCard({listing}) {
  return (
    <Section style={{border: `1px solid ${HAIR}`, borderRadius: "12px",
      backgroundColor: "#fcfbf7", padding: "14px", margin: "20px 0"}}>
      {listing.imageUrl ? (
        <Link href={listing.url}>
          <Img src={listing.imageUrl} alt={listing.title}
            style={{width: "100%", maxWidth: "504px", height: "auto", borderRadius: "9px",
              display: "block", margin: "0 0 14px"}} />
        </Link>
      ) : null}
      <Row>
        <Column style={{verticalAlign: "top"}}>
          <Text style={{margin: 0, fontFamily: SANS, fontSize: "16px", fontWeight: "600",
            color: INK, lineHeight: "1.3"}}>{listing.title}</Text>
          {listing.condition ? (
            <Text style={{margin: "4px 0 0", fontFamily: SANS, fontSize: "13px", color: MOSS}}>
              {listing.condition}
            </Text>
          ) : null}
        </Column>
        <Column style={{width: "90px", verticalAlign: "top", textAlign: "right"}}>
          <Text style={{margin: 0, fontFamily: SERIF, fontSize: "21px", fontWeight: "700",
            color: INK}}>{listing.price}</Text>
        </Column>
      </Row>
      <Section style={{margin: "14px 0 2px"}}>
        <Link href={listing.url} style={{backgroundColor: GOLD, color: "#231704",
          padding: "11px 26px", borderRadius: "10px", fontWeight: "700",
          textDecoration: "none", display: "inline-block", fontSize: "14px",
          fontFamily: SANS}}>Buy Now</Link>
      </Section>
    </Section>
  );
}

function SimilarRow({items}) {
  const cells = items.slice(0, 3);
  const w = `${Math.floor(100 / Math.max(cells.length, 1))}%`;
  return (
    <Section style={{margin: "6px 0 10px"}}>
      <Row>
        {cells.map((l, i) => (
          <Column key={l.id || i} style={{width: w, verticalAlign: "top",
            padding: i === 0 ? "0 6px 0 0" : (i === cells.length - 1 ? "0 0 0 6px" : "0 6px")}}>
            <Link href={l.url} style={{textDecoration: "none"}}>
              {l.imageUrl ? (
                <Img src={l.imageUrl} alt={l.title}
                  style={{width: "100%", height: "auto", borderRadius: "9px", display: "block"}} />
              ) : null}
              <Text style={{margin: "8px 0 0", fontFamily: SANS, fontSize: "13px",
                fontWeight: "600", color: INK, lineHeight: "1.3"}}>{shortTitle(l.title, 48)}</Text>
              <Text style={{margin: "2px 0 0", fontFamily: SERIF, fontSize: "15px",
                fontWeight: "700", color: INK}}>{l.price}</Text>
            </Link>
          </Column>
        ))}
      </Row>
    </Section>
  );
}

function RetargetStillLooking({user = {}, listing = {}, similar = [], variant = "active",
  watchers = null}) {
  const nWatch = Number(watchers) >= 3 ? Number(watchers) : 0;
  const sold = variant === "sold";
  const title = listing.title || "listing";
  return (
    <Base
      preview={sold ?
        `The ${shortTitle(title)} found a new home. A few like it are still available.` :
        "It's still available, plus a few more you might like."}
      uid={user.uid}
      category="retargeting"
    >
      {sold ? (
        <>
          <H1>It sold, but here are a few like it.</H1>
          <P>
            The {title} you checked out found a new home. These are still
            available:
          </P>
          <SimilarRow items={similar} />
          <Button href="https://teeboxmarket.com/">Shop TeeBox</Button>
        </>
      ) : (
        <>
          <H1>Still on the board.</H1>
          <P>
            The {title} you checked out is still available at {listing.price}.
          </P>
          {nWatch ? (
            <Text style={{margin: "0 0 4px", fontFamily: SANS, fontSize: "15px",
              fontWeight: "600", color: "#1f3a2b"}}>
              {nWatch} golfers are watching
            </Text>
          ) : null}
          <HeroCard listing={listing} />
          {similar.length ? (
            <>
              <Text style={{margin: "8px 0 10px", fontFamily: SANS, fontSize: "15px",
                fontWeight: "600", color: INK}}>You might also like:</Text>
              <SimilarRow items={similar} />
            </>
          ) : null}
          <Button href={listing.url} variant="outline">View listing</Button>
        </>
      )}
    </Base>
  );
}

module.exports = RetargetStillLooking;
module.exports.subject = (ctx) => {
  const t = shortTitle(ctx && ctx.listing && ctx.listing.title);
  if (ctx && ctx.variant === "sold") return "It sold, but here are a few like it";
  return t ? `Still thinking about the ${t}?` : "Still thinking about it?";
};
module.exports.preview = (ctx) => (ctx && ctx.variant === "sold" ?
  `The ${shortTitle(ctx.listing && ctx.listing.title)} found a new home. A few like it are still available.` :
  "It's still available, plus a few more you might like.");
