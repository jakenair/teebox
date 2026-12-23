/**
 * ProWelcome — sent the first time a user transitions free → pro.
 *
 * Category: transactional (per CAN-SPAM, subscription notices are
 * transactional and cannot be unsubscribed). Marked as such in Base so
 * the footer shows the "cannot be unsubscribed" copy.
 */
const React = require("react");
const {Base, Button, H1, P} = require("../layout/Base");
const {Section, Row, Column, Text} = require("@react-email/components");

const GREEN_900 = "#0b3d2e";
const GOLD_500 = "#d6a900";
const GRAY_600 = "#4b5563";

function ProWelcome({user = {}} = {}) {
  const firstName = user.firstName || user.displayName || "golfer";
  const dashboardUrl = "https://teeboxmarket.com/?view=shop";
  const manageUrl = "https://teeboxmarket.com/?view=shop";

  return (
    <Base
      preview={previewText({user})}
      uid={user.uid}
      category="transactional"
    >
      <H1>Welcome to Pro Seller</H1>
      <P>
        Thanks for upgrading, {firstName}. Your 6% Pro Seller fee now
        applies to every new sale.
      </P>

      <Section
        style={{
          backgroundColor: "#f5f7f6",
          padding: "16px 20px",
          borderRadius: "6px",
          margin: "16px 0",
          border: `1px solid ${GREEN_900}`,
        }}
      >
        <Text style={{margin: 0, fontSize: "14px", color: GRAY_600, fontWeight: "600"}}>
          Pro Seller benefits
        </Text>
        <Text style={{margin: "8px 0 0", fontSize: "15px", lineHeight: "22px"}}>
          - 6% seller fee instead of 8.5% (minimum $1.70 a sale, never more
          than the standard fee)<br />
          - Pro Seller badge on your listings and storefront<br />
          - Direct support at support@teeboxmarket.com
        </Text>
      </Section>

      <Button href={dashboardUrl}>Go to your seller dashboard</Button>

      <P muted>
        Your subscription renews monthly at $19.99. You can cancel
        any time from{" "}
        <a href={manageUrl} style={{color: GRAY_600, textDecoration: "underline"}}>
          Manage subscription
        </a>
        . Stripe will send a separate receipt for each charge.
      </P>
    </Base>
  );
}

function subject() {
  return "Welcome to Pro Seller";
}

function previewText({user} = {}) {
  const first = (user && (user.firstName || user.displayName)) || "Welcome";
  return `${first}, your lower Pro Seller fee rate is now active.`.slice(0, 90);
}

module.exports = ProWelcome;
module.exports.subject = subject;
module.exports.previewText = previewText;
