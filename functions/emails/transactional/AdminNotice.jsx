/**
 * AdminNotice: transactional. Sent by adminTools when an admin takes listings
 * down or suspends an account. Wording approved by the founder 2026-12-17.
 */
const React = require("react");
const {Base, H1, P} = require("../layout/Base");

function AdminNotice({kind = "pulled", titles = [], reason = ""}) {
  if (kind === "banned") {
    return (
      <Base preview="Your TeeBox account is suspended." category="transactional">
        <H1>Your TeeBox account is suspended</H1>
        <P>You can&apos;t sign in, buy, sell or message, and your listings are down.</P>
        <P><strong>Reason:</strong> {reason}</P>
        <P>Orders already paid for aren&apos;t cancelled.</P>
        <P>Questions? Reply to this email.</P>
      </Base>
    );
  }
  const many = titles.length > 1;
  return (
    <Base preview={many ? "Your listings were taken down." : "Your listing was taken down."} category="transactional">
      <H1>{many ? "Your listings were taken down" : "Your listing was taken down"}</H1>
      {many ? <P>We removed these from TeeBox:</P> : <P>We removed &quot;{titles[0] || "your listing"}&quot; from TeeBox.</P>}
      {many ? titles.map((t, i) => <P key={i}>&quot;{t}&quot;</P>) : null}
      <P><strong>Reason:</strong> {reason}</P>
      <P>Think this is a mistake? Reply to this email.</P>
    </Base>
  );
}

module.exports = AdminNotice;
module.exports.subject = ({kind, titles = []} = {}) => kind === "banned" ? "Your TeeBox account is suspended" :
  titles.length > 1 ? `${titles.length} of your listings were taken down` : "Your listing was taken down";
