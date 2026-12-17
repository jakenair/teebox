/**
 * EbayConnected — transactional. Sent when an eBay store is connected to a
 * TeeBox account, so a connection the seller didn't make is noticed.
 */
const React = require("react");
const {Base, Button, H1, P, Kicker} = require("../layout/Base");

function EbayConnected({username = ""}) {
  const store = username || "Your eBay store";
  return (
    <Base preview={`${store} is connected to your TeeBox account.`} category="transactional">
      <Kicker>Account security</Kicker>
      <H1>eBay was connected</H1>
      <P>
        <strong>{store}</strong> is now connected to your TeeBox account. TeeBox reads your public eBay
        listings to bring them over. Nothing is listed until you choose your items and start syncing.
      </P>
      <P>TeeBox can't see your eBay orders, buyers or messages, and can't change anything on eBay.</P>
      <P>If this wasn't you, disconnect it now and change your password.</P>
      <Button href="https://teeboxmarket.com/settings/tools/">See connected tools</Button>
    </Base>
  );
}

module.exports = EbayConnected;
module.exports.subject = () => "eBay was connected to your TeeBox account";
