/**
 * RetargetListDay2 — Flow A, day 2 after signup, nothing listed yet.
 * Producer: functions/retargetingEmails.js (retargetingEmailsDaily).
 * Copy: founder-supplied 2026-11-10, with the founder's fact-check edits
 * (no "recent sales" claim; prepaid label; "on most sales" from 2026-12-09).
 */
const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");

// minFeeActive: the planner sets it from the America/Chicago send date
// (>= 2026-12-09, when the $1.35 per-sale minimum fee starts).
function RetargetListDay2({user = {}, minFeeActive = false,
  sellUrl = "https://teeboxmarket.com/?view=sell"}) {
  const hey = user.firstName ? `Hey ${user.firstName}, ` : "Hey there, ";
  const keep = minFeeActive ? "You keep 91.5% on most sales" : "You keep 91.5% of the sale";
  return (
    <Base
      preview="List it in about a minute. Caddie does the heavy lifting."
      uid={user.uid}
      category="retargeting"
    >
      <H1>Golf gear deserves a second round.</H1>
      <P>
        {hey}you&apos;ve got a TeeBox account but nothing listed yet. Snap a few
        photos and Caddie, our AI listing assistant, fills in the specs and
        suggests a price. {keep}, and we give you a prepaid shipping label.
      </P>
      <Button href={sellUrl}>List an item</Button>
      <P muted>8.5% seller fee. No listing fees.</P>
    </Base>
  );
}

module.exports = RetargetListDay2;
module.exports.subject = () => "That driver in your garage has a resale value";
module.exports.preview = () => "List it in about a minute. Caddie does the heavy lifting.";
