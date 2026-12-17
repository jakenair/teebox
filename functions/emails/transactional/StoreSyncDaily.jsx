/**
 * StoreSyncDaily — transactional. Once a day, to a seller whose connected
 * eBay or Shopify store changed their TeeBox listings: what was added, what is
 * held (and why), what came down. Built from storeSyncLog (lib/storeSync/policy).
 */
const React = require("react");
const {Base, Button, H1, P, Kicker} = require("../layout/Base");

const LIMIT = 15;
function List({rows}) {
  return (
    <ul style={{margin: "0 0 16px", paddingLeft: "20px"}}>
      {rows.slice(0, LIMIT).map((r, i) => <li key={i} style={{margin: "0 0 4px"}}>{r.title}{r.reason ? ` (${r.reason})` : ""}</li>)}
      {rows.length > LIMIT ? <li>and {rows.length - LIMIT} more</li> : null}
    </ul>
  );
}

function StoreSyncDaily({source = "eBay", added = [], held = [], removed = [], price = []}) {
  const n = (a, one, many) => `${a.length} ${a.length === 1 ? one : many}`;
  return (
    <Base preview={`${source} sync: ${n(added, "added", "added")}, ${n(held, "held", "held")}, ${n(removed, "removed", "removed")}.`} category="transactional">
      <Kicker>{source} sync</Kicker>
      <H1>Your {source} sync today</H1>
      {added.length ? <><P><strong>Added to TeeBox: {added.length}</strong></P><List rows={added} /></> : null}
      {held.length ? <><P><strong>Held, needs a detail from you: {held.length}</strong></P><List rows={held} /></> : null}
      {removed.length ? <><P><strong>Taken off TeeBox: {removed.length}</strong></P><List rows={removed} /></> : null}
      {price.length ? <><P><strong>Prices changed to match {source}: {price.length}</strong></P><List rows={price} /></> : null}
      <Button href="https://teeboxmarket.com/settings/tools/">See your store</Button>
    </Base>
  );
}

module.exports = StoreSyncDaily;
module.exports.subject = ({source = "eBay", added = [], removed = []} = {}) =>
  `Your ${source} sync: ${added.length} added, ${removed.length} removed`;
