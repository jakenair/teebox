/**
 * InterestHeatingUp — sent to the OTHER watchers of a listing when it gains a
 * like or crosses the daily distinct-viewer threshold. Producer:
 * functions/listingInterest.js (onListingInterestEvent). Capped at one per
 * (listing, watcher) per 7 days and one per watcher per day.
 *
 * Counts are pre-filtered by lib/listingInterestCore.heatDisplayCounts:
 * `watchers` is null below 2 and `views` is null below 5, and a null count
 * is simply not printed.
 */
const React = require("react");
const {Base, Button, H1, P, Kicker, ProductRow} = require("../layout/Base");
const {Text} = require("@react-email/components");

function fmtPrice(cents) {
  const n = Number(cents || 0) / 100;
  if (!n) return null;
  return Number.isInteger(n) ? `$${n.toLocaleString("en-US")}` : `$${n.toFixed(2)}`;
}

function InterestHeatingUp({user = {}, listing = {}, counts = {}}) {
  const title = listing.title || "this listing";
  const price = fmtPrice(listing.priceCents);
  const url = `https://teeboxmarket.com/listing/${listing.id || ""}`;
  const watchers = Number(counts.watchers) || 0;
  const views = Number(counts.views) || 0;
  const stats = [];
  if (watchers >= 2) stats.push(`${watchers} golfers are watching`);
  if (views >= 5) stats.push(`${views} views today`);

  return (
    <Base
      preview={watchers >= 2 ?
        `You're not the only one with an eye on ${title}.` :
        `${title} is getting attention today.`}
      uid={user.uid}
      category="listingActivity"
    >
      <Kicker>On your watchlist</Kicker>
      <H1>You&apos;re not the only one eyeing this</H1>
      <ProductRow
        imageUrl={listing.imageUrl}
        name={title}
        desc={listing.condition || null}
        price={price}
      />
      {stats.length ? (
        <Text
          style={{
            margin: "0 0 18px",
            fontSize: "15px",
            fontWeight: "600",
            color: "#1f3a2b",
          }}
        >
          {stats.join(" · ")}
        </Text>
      ) : null}
      <P>
        Every listing on TeeBox is a single piece of gear. If somebody else buys
        it first, it&apos;s gone.
      </P>
      <Button href={url}>View listing</Button>
      <P muted>
        You&apos;re getting this because you liked this listing. We send at most
        one of these a day.
      </P>
    </Base>
  );
}

module.exports = InterestHeatingUp;
module.exports.subject = (ctx) => {
  const title = String((ctx && ctx.listing && ctx.listing.title) || "your watchlist item");
  const w = Number(ctx && ctx.counts && ctx.counts.watchers) || 0;
  const s = w >= 2 ? `${w} golfers are watching ${title}` : `Interest is heating up: ${title}`;
  return s.length > 50 ? s.slice(0, 49) + "…" : s;
};
