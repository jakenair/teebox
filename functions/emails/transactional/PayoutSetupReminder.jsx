const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");

/**
 * Payout-setup reminder (r422; copy 2026-11-30: the listing is live, buyers
 * can't pay yet). lib/payoutReminders.js sends this with the push on
 * reminders 1 and 4, and on 2 and 3 only when no push was delivered.
 * Category payoutReminders, so the footer carries an unsubscribe link and an
 * opt-out is honored by lib/email preflight. Copy comes from
 * payoutReminders.copyFor so push and email always match.
 */
function PayoutSetupReminder({user = {}, copy = {}, setupUrl, stage = 1}) {
  const setup = setupUrl || "https://teeboxmarket.com/?payouts=setup";
  const heading = copy.emailSubject || copy.title || "Set up payouts so buyers can pay";
  return (
    <Base preview={heading} uid={user.uid} category="payoutReminders">
      <H1>{heading}</H1>
      <P>{copy.emailIntro || "Buyers can't check out until you set up payouts."}</P>
      {copy.hideLine ? <P>{copy.hideLine}</P> : null}
      <P>
        Stripe will ask for your name, address, date of birth, the last 4 of
        your SSN and a bank account. It takes about 3 minutes. Buyers pay
        through TeeBox and Stripe sends the money to your bank. Nothing is
        charged to you.
      </P>
      <Button href={setup}>Set up payouts</Button>
      {stage >= 4 && copy.viewsUsed
        ? <P muted>This is the last reminder we'll send about it.</P>
        : null}
    </Base>
  );
}

module.exports = PayoutSetupReminder;
module.exports.subject = (ctx) => (ctx && ctx.copy && (ctx.copy.emailSubject || ctx.copy.title)) ||
  "Set up payouts so buyers can pay";
