/**
 * RetargetListDay7 — Flow A, day 7 after signup, nothing listed yet.
 * Producer: functions/retargetingEmails.js (retargetingEmailsDaily).
 * Copy: founder-supplied 2026-11-10, verbatim. `newListingsCount` is the
 * non-test listings created in the last 7 days, computed at send time; the
 * planner passes null below MIN_NEW_LISTINGS_TO_PRINT (5) and the count-free
 * first sentence is used instead.
 */
const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");

function RetargetListDay7({user = {}, newListingsCount = null,
  sellUrl = "https://teeboxmarket.com/?view=sell"}) {
  const n = Number(newListingsCount) || 0;
  const lead = n >= 5 ?
    `${n.toLocaleString("en-US")} new listings went up on TeeBox this week.` :
    "New listings are going up on TeeBox every week.";
  return (
    <Base
      preview="Your old putter could be someone's new gamer."
      uid={user.uid}
      category="retargeting"
    >
      <H1>Clean out the bag. Fund the next round.</H1>
      <P>
        {lead} Buyers are looking for drivers, wedges, putters and apparel, and
        most of us have something sitting in the garage. List it in a minute and
        Caddie will suggest a price.
      </P>
      <Button href={sellUrl}>Start a listing</Button>
    </Base>
  );
}

module.exports = RetargetListDay7;
module.exports.subject = () => "Golfers are shopping on TeeBox this week";
module.exports.preview = () => "Your old putter could be someone's new gamer.";
