# Part 1. Partner API Terms of Use

Effective date: December 3, 2026

Version: 2026-12-03

## The short version

TeeBox lets approved listing tools create, edit and end listings for TeeBox sellers who choose to connect them. You get one partner key. Each seller gives you their own connection key and can take it back at any time. You act only on the seller's instruction, you keep keys and seller data safe, and you delete a seller's data when they disconnect. The API never touches money. TeeBox can pause your key at once. Disputes are governed by Illinois law and resolved in Cook County, Illinois.

This summary is for convenience. The numbered sections below are the agreement.

## 1. Definitions

1.1 **"TeeBox", "we", "us"** means TeeBox Market LLC, an Illinois limited liability company doing business as TeeBox.

1.2 **"Partner", "you"** means the company or other legal entity that accepts these Partner Terms.

1.3 **"Service"** has the meaning in the TeeBox Terms of Service: the TeeBox website, mobile applications and related services.

1.4 **"API"** means version 1 of the TeeBox Seller API: the endpoints, keys, sandbox, documentation and OpenAPI file that TeeBox makes available at teeboxmarket.com/developers, as changed from time to time.

1.5 **"Tool"** means the Partner product that calls the API.

1.6 **"Seller"** means a TeeBox account holder who connects the Tool to their TeeBox account.

1.7 **"Partner Key"** means the key TeeBox issues to the Partner to identify the Tool (prefix `pk_test_` or `pk_live_`).

1.8 **"Connection Key"** means the key a Seller generates in TeeBox for one Tool (prefix `sk_conn_test_` or `sk_conn_live_`). A Connection Key works only together with the Partner Key of the Tool it was made for.

1.9 **"Keys"** means the Partner Key and all Connection Keys the Partner holds.

1.10 **"Connection"** means a Seller's active authorization of the Tool, represented by a Connection Key.

1.11 **"Sandbox"** means the test environment reached with test keys. **"Live API"** means the environment reached with live keys.

1.12 **"Seller Data"** means everything the API returns about a Seller or their listings, the Seller's Connection Key, and anything the Partner derives from them.

1.13 **"Seller Content"** means the titles, descriptions, specifications, prices and photos of a Seller's listings.

1.14 **"Documentation"** means the pages and files at teeboxmarket.com/developers.

1.15 **"TeeBox Policies"** means the TeeBox Terms of Service, Privacy Policy, Acceptable Use Policy, Refund and Returns Policy and DMCA Notice and Takedown Procedure, as published at teeboxmarket.com.

## 2. Acceptance and who may accept

2.1 These Partner Terms form a binding agreement between the Partner and TeeBox. The Partner accepts them by signing them, by clicking to accept them, or by using a live Partner Key, whichever happens first.

2.2 Only a legal entity may be a Partner. The person who accepts states that they are at least 18 years old and have authority to bind the Partner.

2.3 Partners are approved one at a time, at TeeBox's discretion. TeeBox may decline an application without giving a reason. Approval of the Sandbox is not approval for the Live API.

2.4 The Partner must be organized in, and operate the Tool from, the United States.

2.5 The Partner will give TeeBox accurate company and contact details and keep them current. TeeBox sends notices to the contact email on file.

2.6 These Partner Terms govern the Partner's use of the API. The Partner's own use of the TeeBox website or apps as an account holder, if any, is governed by the TeeBox Terms of Service. If these Partner Terms and the Documentation disagree, these Partner Terms control.

## 3. API keys and security

3.1 **One key per Partner.** TeeBox issues one Partner Key per environment to each approved Partner. TeeBox shows a key once and stores only a one-way hash of it, so TeeBox cannot show it again.

3.2 **Two keys on every request.** Each request must carry the Partner Key and one Seller's Connection Key. Test keys and live keys cannot be mixed.

3.3 **Confidentiality of Keys.** Keys are TeeBox's confidential information. The Partner will:

  (a) keep the Partner Key on its own servers and never place it in a browser, mobile app, browser extension, public repository, log, support ticket or email;

  (b) store each Connection Key encrypted at rest and use it only for the Seller who supplied it;

  (c) limit access to Keys to staff and systems that need them to run the Tool;

  (d) never ask a Seller for their TeeBox password, sign-in code or session, and never sign in to TeeBox as a Seller.

3.4 **No sharing.** The Partner will not share, sell, transfer or sublicense a Key, and will not let any other company or product call the API with its Keys. A contractor that runs the Tool for the Partner may handle Keys only under section 8.7.

3.5 **Rotation.** TeeBox may replace the Partner Key at any time, and will do so at the Partner's request. When a Partner Key is replaced, the old key stops working at once; there is no overlap period. Existing Connections continue under the new Partner Key. The Partner will request a replacement at least once every 12 months and whenever a person with access to the key leaves the Partner.

3.6 **Notice of a key compromise.** If the Partner knows or reasonably suspects that a Key has been disclosed to or used by someone who should not have it, the Partner will tell TeeBox at legal@teeboxmarket.com without undue delay and in any case within 24 hours of finding out.

3.7 **Notice of a security incident.** If the Partner discovers unauthorized access to, or loss or disclosure of, Seller Data in its systems or a subprocessor's, the Partner will tell TeeBox without undue delay and in any case within 72 hours of discovery, and will say what happened, which Sellers and data are affected, and what the Partner has done about it. The Partner will keep TeeBox informed, cooperate with TeeBox's investigation, and pay the reasonable cost of any notices the law requires because of the incident. The Partner will not name TeeBox in a public statement about the incident without TeeBox's written consent, except where the law requires it.

3.8 **Responsibility.** The Partner is responsible for every request made with its Partner Key, whether or not the Partner authorized it, until the Partner has told TeeBox the key is compromised and TeeBox has replaced or disabled it.

3.9 **What TeeBox may do.** TeeBox may replace, pause or disable any Key at any time to protect Sellers, buyers or the Service. Requests that repeatedly present Keys that do not work may be slowed or refused. A Seller's Connection Key also stops working if the Seller secures their account (for example by changing their password) after connecting the Tool; the Seller must then connect again.

## 4. Licence and its limits

4.1 **Licence.** While these Partner Terms are in force and the Partner complies with them, TeeBox grants the Partner a limited, non-exclusive, non-transferable, non-sublicensable, revocable licence to call the API from the Tool, and to use the Documentation, only to create, read, edit and end TeeBox listings for Sellers who have a current Connection to the Tool.

4.2 **What the API does.** At the date of these Partner Terms the API lets the Tool: confirm which Seller a Connection belongs to and whether that Seller can list; read TeeBox's categories and listing rules; read the Seller's listings; create a listing; edit a listing; and end a listing. The Sandbox also has a test call that marks a test listing sold.

4.3 **What the API does not do.** The API has no endpoint for payments, payouts, refunds, transfers, orders, buyers, messages or Stripe, and gives the Partner no right to any of them. Sellers handle sales in TeeBox. The API has no webhooks; the Tool learns of changes by polling. The API has no OAuth flow; a Seller connects by generating a Connection Key in TeeBox and pasting it into the Tool. Nothing in these Partner Terms promises that any of these will be added.

4.4 **Limits.** The Partner will not, and will not help anyone else to:

  (a) use the API for any purpose other than section 4.1;

  (b) copy, modify, reverse engineer or build a competing marketplace from the API or the Service, except that this does not restrict the Tool's ordinary work of listing a Seller's items on other marketplaces at the Seller's instruction;

  (c) use Seller Data to train a machine-learning model, to build a pricing database, or to profile Sellers, other than to provide the Tool to that Seller;

  (d) present the Tool as made, endorsed or operated by TeeBox.

4.5 **Reserved rights.** TeeBox keeps all rights in the API, the Documentation and the Service that these Partner Terms do not expressly grant. The Partner keeps all rights in the Tool.

## 5. Acceptable use

5.1 **TeeBox Policies apply.** The Partner will not use the API to do anything a Seller may not do under the TeeBox Policies, and will not cause a Seller to break them.

5.2 **No scraping beyond the API.** The TeeBox Acceptable Use Policy prohibits scraping and says that bulk programmatic access requires written permission. These Partner Terms are that permission, and only for the API. The Partner will not collect TeeBox listings, profiles or pricing data from the TeeBox website, apps, feeds or any source other than the API, and will not use the API to read data about anyone other than a connected Seller.

5.3 **No circumventing limits.** The Partner will not get around a rate limit, daily cap or technical control, for example by using more than one Partner Key, by asking a Seller to create several TeeBox accounts or several Connections, by spreading one Seller's listings across accounts, or by disguising the source of requests.

5.4 **No fake, duplicate or bulk junk listings.** The Partner will not create, and will take reasonable steps to stop the Tool being used to create:

  (a) a listing for an item the Seller does not have for sale;

  (b) more than one active listing for the same single item;

  (c) placeholder, test or keyword-stuffed listings on the Live API;

  (d) listings created in volume without the Seller having chosen each item or a defined set of items to list.

5.5 **No prohibited items.** The Partner will not knowingly submit a listing for an item on the prohibited-items list in the Acceptable Use Policy (including counterfeit or replica goods and stolen merchandise), and will stop submitting listings for a Seller when TeeBox tells it that Seller is doing so.

5.6 **Photos.** The Acceptable Use Policy requires that primary listing photos be photographs of the specific unit for sale and prohibits stock photos, manufacturer images and photos copied from other listings as the primary image. The Tool will submit only photos the Seller supplied for that item, and will not substitute or add stock or catalogue images. Photo links sent to the API must be public `https` links that the Partner or the Seller has the right to let TeeBox download and copy.

5.7 **No automation of Seller consent.** A Seller must confirm that they are 18 or older and agree to TeeBox's Seller Terms themselves, once, in TeeBox. The Tool will never do this for a Seller, will never state or imply to TeeBox that a Seller has done so, and will not script, embed, pre-fill or automate any TeeBox consent, sign-in, re-authentication or key-generation screen. Until a Seller has confirmed, the API refuses to create listings for them (`seller_consent_required`); the Tool will show the Seller the message returned and will not retry around it.

5.8 **Accurate attribution.** TeeBox records which Partner and which Connection created or ended a listing through the API. The Partner will not hide, alter or misstate who made a request, will not use one Seller's Connection Key to act for another person, and will show the Seller in the Tool which listings the Tool created or changed on TeeBox.

5.9 **Accurate content.** The Tool will send listing content as the Seller provided or approved it. If the Tool generates or rewrites titles, descriptions, condition grades or specifications (including with AI), the Seller must be able to review them before they are sent, and the Partner is responsible for their accuracy as between the Partner and TeeBox.

5.10 **No off-platform payment.** The Tool will not insert into a listing any contact details, links or wording that directs a buyer to pay outside TeeBox checkout.

5.11 **No harm to the Service.** The Partner will not send malware, probe or test the security of the Service without TeeBox's written consent, or use the API in a way that could damage, overload or impair the Service.

5.12 **Law.** The Partner will comply with the laws that apply to it and to the Tool, including consumer-protection, privacy, intellectual-property and export laws.

## 6. Rate limits and quotas

6.1 **Current limits.** At the date of these Partner Terms the API enforces the following. The Documentation and `GET /v1/categories` state the current values.

| Limit | Value |
| --- | --- |
| Requests per minute, per Connection | 120 |
| Requests per minute, per Partner Key, all Sellers together | 1,200 |
| New listings per Seller in a rolling 24 hours, counted together with the Seller's CSV uploads | 25 as standard; 200 for Sellers TeeBox has approved for the higher limit or who hold a TeeBox Pro plan; TeeBox may set a different figure for an individual Seller |
| Photo downloads per Seller in a rolling 24 hours (creates and edits; failed downloads count and are not given back) | 500 as standard; 4,000 for Sellers on the 200-listing limit |
| Photo links per listing | 10 |
| Each photo | 15 MB and 60 megapixels at most; must finish downloading within 10 seconds; at most 3 redirects; JPEG, PNG, WebP, GIF or HEIC |
| Listings per page when reading | 50 by default, 100 at most |
| Request body | 256 KB |
| Idempotency keys remembered | 24 hours |
| Times a Seller may connect the same Tool in a day | 10 |
| Active Connections per Seller per Tool | 1 (connecting again replaces the old Connection Key) |

6.2 **Listing rules.** Listings made through the API follow the same rules as listings made in TeeBox, including: price of at least $5 in US dollars; 1 to 10 photos; quantity from 1 to 99; title, brand and description of at most 120, 60 and 4,000 characters. TeeBox sets a listing's expiry date the same way it does for a listing made in TeeBox.

6.3 **Daily caps belong to the Seller.** The new-listing and photo-download caps are per Seller, not per Tool. Listings the Seller creates by CSV upload, or through another connected tool, count against the same cap.

6.4 **When a limit is reached.** The API answers with HTTP 429 and says when to retry. The Tool will wait at least that long and will not retry in a tight loop.

6.5 **Polling.** Because there are no webhooks, the Tool keeps in step by asking for listings changed since a time (`updated_since`). The Tool will poll no more often than it reasonably needs.

6.6 **Changes to limits.** TeeBox may change any limit. TeeBox will give at least 30 days' notice by email before lowering a limit in section 6.1 for all Partners, except that TeeBox may lower a limit at once, for one Partner or for all, where it reasonably believes this is needed to protect the Service, Sellers or buyers, or to stop a breach of these Partner Terms. TeeBox will tell the affected Partner promptly afterwards.

6.7 **No right to capacity.** Limits are ceilings, not commitments. TeeBox does not promise that any volume of requests will be accepted.

## 7. Seller authorization and the Partner's duties to Sellers

7.1 **How a Seller connects.** A Seller connects the Tool in TeeBox, on the Connected tools page, by reviewing what the Tool can and cannot do, ticking a box to allow it, and receiving a Connection Key that they paste into the Tool. TeeBox keeps a record of each grant and each disconnection.

7.2 **Act only on instruction.** The Partner will use a Connection only to do what that Seller has told the Tool to do, either item by item or by a setting the Seller turned on and can turn off. The Partner will not create, edit or end a Seller's TeeBox listings for the Partner's own purposes.

7.3 **Listings the Tool did not create.** The API returns all of a connected Seller's TeeBox listings, including listings the Seller made in TeeBox or with another tool (each listing shows whether the Tool created it). The Tool will not edit or end a listing it did not create unless the Seller has clearly chosen to let it manage that listing.

7.4 **Tell the Seller the truth about the Connection.** Before asking a Seller for a Connection Key, the Tool will tell them, in plain words, what it will do with their TeeBox listings. The Tool will not describe the Connection as giving it, or TeeBox as giving it, access to orders, buyers, messages or payments, or to anything about payouts beyond whether they are set up.

7.5 **Honour disconnects promptly.** A Seller can disconnect the Tool in TeeBox at any time, and the Connection Key stops working at once. When the API answers `connection_revoked` or `invalid_connection_key` for a Seller, or the Seller tells the Partner they have disconnected, the Partner will:

  (a) stop sending requests for that Seller immediately;

  (b) delete that Seller's Connection Key within 24 hours;

  (c) delete that Seller's Seller Data as section 8.5 requires;

  (d) not ask the Seller to reconnect more than is reasonable, and never by a message that looks like it comes from TeeBox.

7.6 **Let the Seller leave from the Tool too.** The Tool will give the Seller a way to remove their TeeBox connection inside the Tool, which deletes the Connection Key from the Partner's systems. The Tool will tell the Seller that the sure way to end access is to disconnect in TeeBox.

7.7 **Listings stay after a disconnect.** Disconnecting does not remove listings the Tool created. They remain the Seller's TeeBox listings and the Seller manages them in TeeBox.

7.8 **Sold, ended and removed listings.** The Tool will keep its record of a Seller's TeeBox listings current:

  (a) when the API shows a listing as `sold` or `ended`, the Tool will promptly, and in any case within 24 hours, stop treating it as an active TeeBox listing;

  (b) when a request for a listing returns HTTP 404 (`listing_not_found`), that listing has been deleted or removed from TeeBox; the Tool will delist it on its side, meaning it will stop treating it as a TeeBox listing, stop trying to change it, and tell the Seller. Deleted listings do not appear in `updated_since` results, so the Tool will re-check each TeeBox listing it tracks at least once every 24 hours;

  (c) when the Tool learns that an item listed on TeeBox has sold somewhere else, it will end the TeeBox listing (or reduce the available quantity) promptly, and in any case within 60 minutes, so that a TeeBox buyer cannot buy an item that is gone;

  (d) the Tool will not re-create a listing that TeeBox removed, or re-submit content the API refused for breaking TeeBox's listing rules (`content_violation`), unless the Seller has changed it to fix the problem.

7.9 **Checkout in progress.** While a TeeBox buyer is checking out, the API refuses to edit or end the listing (`checkout_in_progress`). The API never cancels a checkout, and the Tool will not try to work around this.

7.10 **Sellers who cannot list.** When the API says a Seller's account cannot list (`seller_disabled`, `seller_not_found`), the Tool will stop syncing that Seller and will not help them list through another account.

7.11 **Support.** The Partner supports its own Tool. The Partner will give Sellers a working support contact and will pass to TeeBox, at support@teeboxmarket.com, any Seller report that is about TeeBox rather than the Tool.

7.12 **Records.** The Partner will keep records that show the Seller's instruction for each listing the Tool created on TeeBox for 12 months after creating it, and will give them to TeeBox on reasonable request when TeeBox is looking into a complaint, a dispute or suspected abuse.

7.13 **The Partner's terms with Sellers.** The Partner's own terms with a Seller must not conflict with these Partner Terms and must not claim rights in the Seller's TeeBox account or listings beyond what the Seller needs to give for the Tool to work.

## 8. Data handling and privacy

8.1 **What the API exposes.** At the date of these Partner Terms the API returns, for a connected Seller:

  (a) the Seller's TeeBox display name;

  (b) whether the Seller can currently list and, if not, a short reason written for the Seller;

  (c) whether the Seller's payouts are set up (yes or no only, and never payout amounts, balances or bank details);

  (d) the Seller's daily listing limit, how many listings they have created in the current window, and when the window resets;

  (e) the Seller's listings: identifier, public link, status, title, brand, category, condition, price, quantity, quantity sold, quantity available, description, specifications, photo links, the dates it was created, updated, sold, ended and will expire, and whether it was created through the API, by CSV or in TeeBox.

The API does not return a Seller's email address, phone number, postal address, password, orders, buyers, messages, reviews, payout amounts, balances or bank details.

8.2 **Purpose limit.** The Partner will collect, use, keep and disclose Seller Data only to provide the Tool to the Seller it relates to, at that Seller's instruction, and to meet its duties under these Partner Terms. The Partner will not use Seller Data for any other purpose, including advertising, building audiences, enriching other data sets, or contacting the Seller about anything other than the Tool.

8.3 **No sale or sharing.** The Partner will not sell, rent or trade Seller Data, will not share it for cross-context behavioural advertising, and will not combine it with data from other sources except as needed to list that Seller's items on the marketplaces that Seller has chosen.

8.4 **What the Partner may store.** The Partner may store the Seller Data it needs to run the Tool for a connected Seller, for as long as that Seller's Connection is active. The Partner will store Connection Keys only as section 3.3 allows.

8.5 **Retention and deletion.** The Partner will delete a Seller's Seller Data from its live systems within 30 days, and from backups within 90 days, after the earliest of: the Seller disconnecting; the Seller asking the Partner to delete it; the API reporting that the Seller's account no longer exists; or these Partner Terms ending. The Partner need not delete a copy of listing content that the Seller separately gave the Partner (for example by uploading it to the Tool directly), which the Partner holds under its own terms with the Seller. The Partner will confirm deletion in writing if TeeBox asks.

8.6 **Security standard.** The Partner will protect Seller Data and Keys with administrative, technical and physical safeguards that are at least reasonable for a business of its kind and no weaker than those it uses for its own confidential data, including: encryption in transit; encryption of Connection Keys at rest; access limited to those who need it; multi-factor authentication for staff with access to production systems; logging of access; and prompt security patching.

8.7 **Subprocessors.** The Partner may use hosting and other service providers to run the Tool only if each is bound in writing to protections for Seller Data and Keys at least as strong as these Partner Terms. The Partner is responsible for what its service providers do. The Partner will give TeeBox a current list of the service providers that handle Seller Data or Keys when TeeBox asks.

8.8 **Location.** The Partner will store and process Seller Data and Keys in the United States.

8.9 **Deletion and privacy requests.** If a Seller asks the Partner to access, correct or delete their data, the Partner will handle the request for the data it holds. If TeeBox tells the Partner that a Seller has asked TeeBox to delete their data or has deleted their TeeBox account, the Partner will delete that Seller's Seller Data within the time in section 8.5 and confirm when done. Each party will give the other reasonable help in answering a Seller's privacy request or a regulator's enquiry about the Connection.

8.10 **Role of the parties.** To the extent the California Consumer Privacy Act as amended applies to Seller Data that TeeBox makes available, the Partner: (a) will process it only for the limited and specified purpose in section 8.2; (b) will not sell or share it; (c) will not keep, use or disclose it outside the direct relationship between the Partner and the Seller or for any other commercial purpose; (d) will not combine it with personal information from other sources except as section 8.3 allows; (e) will give it the level of privacy protection that law requires; (f) will tell TeeBox if it decides it can no longer meet these obligations; and (g) agrees that TeeBox may take reasonable steps to stop and remedy unauthorized use, including by disabling the Partner Key.

8.11 **TeeBox's own records.** TeeBox logs API requests, including the Partner, the Connection, the Seller, the request, the result and a shortened one-way hash of the calling IP address, and at the date of these Partner Terms keeps those log entries for 90 days. TeeBox keeps its records of Seller authorizations and disconnections for longer. TeeBox handles personal information under its Privacy Policy.

8.12 **Buyer data.** The API returns no buyer data. If the Partner comes to hold any data about a TeeBox buyer through the Tool, it will tell TeeBox and delete it.

8.13 **Checks.** If TeeBox has reasonable grounds to think the Partner is in breach of section 3, 5 or 8, the Partner will answer TeeBox's written questions about its compliance within 10 business days and will give TeeBox the evidence it reasonably asks for.

## 9. Content and intellectual property

9.1 **Seller Content belongs to the Seller.** Under the TeeBox Terms of Service, section 9, a Seller keeps ownership of the content they upload and grants TeeBox "a worldwide, royalty-free, non-exclusive license to host, reproduce, display, and distribute that content for the purpose of operating and promoting the Service." That licence applies to Seller Content submitted through the API exactly as it applies to content submitted in TeeBox.

9.2 **The Partner's assurance about content it sends.** Each time the Tool sends Seller Content to the API, the Partner states that the Seller supplied or approved it and that the Partner has the Seller's authority to submit it to TeeBox on the Seller's behalf and on the terms of the TeeBox Terms of Service. To the extent the Partner itself holds any rights in content the Tool sends (for example in text the Tool generated), the Partner grants TeeBox the same licence as in section 9.1.

9.3 **No licence to the Partner in Seller Content from TeeBox.** TeeBox does not grant the Partner any rights in Seller Content. The Partner's right to use a Seller's content comes from the Seller.

9.4 **Photos.** TeeBox downloads the photo links the Tool sends, copies the images to TeeBox storage, re-encodes and resizes them, removes embedded metadata, and runs an automated safety check on them, the same as for photos uploaded in TeeBox. TeeBox may refuse or remove a photo.

9.5 **Moderation.** Listings made through the API go through the same moderation, photo scanning and price rules as listings made in TeeBox. TeeBox may hold a listing for review, refuse it, hide it, end it or remove it, and need not tell the Partner why. A decision by TeeBox to take a listing down is not reversed by editing it.

9.6 **No authenticity or verification claims.** TeeBox does not authenticate items or verify Sellers through the API, and a listing's status (including `active` or `under_review`) says nothing about whether an item is genuine. The Partner will not state or suggest, in the Tool or anywhere else, that TeeBox has authenticated, verified, inspected or approved an item or a Seller.

9.7 **Copyright complaints.** TeeBox handles copyright notices under its DMCA Notice and Takedown Procedure at teeboxmarket.com/dmca.html, and trademark and counterfeit reports under section 4 of that page. TeeBox may remove a listing made through the API in response to a notice, and a strike may be recorded against the Seller under the repeat-infringer policy on that page. If the Partner receives a complaint that content the Tool sent to TeeBox infringes someone's rights, it will tell TeeBox at legal@teeboxmarket.com promptly.

9.8 **Feedback.** If the Partner gives TeeBox suggestions about the API, TeeBox may use them freely and without payment, and the Partner will not claim any right in what TeeBox builds as a result.

## 10. TeeBox branding

10.1 The TeeBox name, logo and website design are the property of TeeBox Market LLC.

10.2 While these Partner Terms are in force, the Partner may use the name "TeeBox" in plain text, and the TeeBox logo in the form TeeBox supplies, only to tell Sellers truthfully that the Tool can list to TeeBox. The Partner will follow any brand instructions TeeBox gives and will stop any use TeeBox objects to within 5 business days of being asked.

10.3 The Partner will not: use "TeeBox" in the Tool's name, in a company or domain name, or in a search-advertising keyword; alter the logo; or say or suggest that TeeBox is its partner in any legal sense, or sponsors, endorses or certifies the Tool. "Works with TeeBox" and "Lists to TeeBox" are acceptable.

10.4 TeeBox may name the Partner and the Tool, in plain text, in the list of tools a Seller can connect and in the Documentation. TeeBox will ask before using the Partner's logo.

10.5 Neither party will issue a press release about the other without the other's written consent.

## 11. Availability and changes

11.1 **No service level.** TeeBox does not commit to any uptime, response time, support response or error rate for the API. The API may be slow, unavailable or changed at any time. TeeBox has no duty to keep offering the API.

11.2 **Versioning.** The API is version 1, and the version is in the path (`/v1`). TeeBox may add endpoints, optional request fields, response fields, statuses and error codes to version 1 at any time without notice. The Tool must tolerate response fields, statuses and error codes it does not recognise.

11.3 **Breaking changes and deprecation.** For the Live API, TeeBox will give at least 90 days' notice by email before it removes an endpoint, removes or renames a field the Tool sends or receives, or retires version 1. TeeBox may act with less or no notice where it reasonably believes that is needed for security, to comply with law, to protect Sellers or buyers, or to stop abuse.

11.4 **Rules that follow the marketplace.** Categories, specification fields, allowed values, listing rules and moderation rules are marketplace rules, not part of the API contract. They may change at any time without notice; the Tool reads the current ones from `GET /v1/categories`.

11.5 **Sandbox.** The Sandbox is provided as is, with no notice period for any change, and is covered by Part 3 where the Partner has agreed to it.

11.6 **Live API access.** Live keys are issued only to Partners TeeBox approves. Nothing in these Partner Terms obliges TeeBox to approve the Partner, or to keep the Live API open.

11.7 **Changes to these Partner Terms.** TeeBox may change these Partner Terms. TeeBox will email the Partner's contact address at least 30 days before a material change takes effect, or sooner where the change is needed for legal or security reasons. If the Partner does not agree, it must stop using the API and may end these Partner Terms under section 13.2 before the change takes effect. Using the API after that date is acceptance.

## 12. Fees

12.1 TeeBox charges the Partner no fee for the API at the date of these Partner Terms.

12.2 TeeBox may introduce fees for the API, or for particular features or volumes, by giving the Partner at least 60 days' written notice. No fee applies to the Partner unless it keeps using the charged feature after the notice period. The Partner may end these Partner Terms before then without charge.

12.3 Nothing in these Partner Terms changes the marketplace fee or any other amount a Seller owes TeeBox under the TeeBox Terms of Service. The Partner has no right to any share of it.

12.4 The Partner will not charge a Seller a fee that is described as a TeeBox fee, and will not add any amount to a TeeBox listing price that the Seller did not set. The Partner sets its own prices for the Tool.

12.5 Each party pays its own costs of performing these Partner Terms.

## 13. Suspension and termination

13.1 **Suspension (the kill switch).** TeeBox may pause the Partner Key at any time, with or without notice, where it reasonably believes that: the Partner has breached these Partner Terms; a Key is compromised; the Tool is causing harm or risk to Sellers, buyers or the Service; the law requires it; or the Partner has not answered a request under section 8.13. A pause takes effect on the next request. While the Partner Key is paused, every Connection made for the Tool is paused too (the API answers `partner_disabled`), and Sellers cannot make new Connections to the Tool. TeeBox will tell the Partner the reason as soon as it reasonably can, unless the law or the safety of the Service prevents that, and will lift the pause when it is satisfied the cause has been dealt with.

13.2 **Ending by the Partner.** The Partner may end these Partner Terms at any time by written notice to TeeBox. TeeBox will then disable the Partner Key.

13.3 **Ending by TeeBox.** TeeBox may end these Partner Terms: (a) at any time on 30 days' written notice; or (b) at once by written notice if the Partner materially breaches them, becomes insolvent, or is acquired by or merges with a business that operates a marketplace competing with TeeBox.

13.4 **What happens on ending.** When these Partner Terms end:

  (a) the licences in sections 4 and 10 end and the Partner must stop using the API and the TeeBox name and logo;

  (b) TeeBox disables the Partner Key, which stops every Connection made for the Tool;

  (c) the Partner deletes all Keys at once and all Seller Data within the time in section 8.5, and confirms in writing if asked;

  (d) the Partner tells its connected Sellers that the Tool no longer works with TeeBox;

  (e) listings the Tool created stay on TeeBox as the Sellers' listings, under the TeeBox Terms of Service.

13.5 **Notice to Sellers.** TeeBox may tell Sellers that a Tool has been paused or removed, and why.

13.6 **No compensation.** Neither party owes the other compensation because these Partner Terms were suspended or ended in line with this section.

13.7 **Survival.** Sections 1, 3.3, 3.4, 3.7, 3.8, 4.4, 4.5, 7.12, 8, 9, 13.4 to 13.7, and 14 to 20 continue after these Partner Terms end.

## 14. Confidentiality

14.1 "Confidential Information" means Keys, non-public details of the API or TeeBox's plans, security information, and anything else a party marks or would reasonably understand to be confidential. It does not include information that is public through no fault of the receiver, that the receiver already knew, or that the receiver developed independently.

14.2 Each party will use the other's Confidential Information only to perform these Partner Terms, will protect it with reasonable care, and will not disclose it except to staff and service providers who need it and are bound to protect it, or where the law requires (after giving notice, if the law allows).

14.3 These duties last while these Partner Terms are in force and for 3 years afterwards, and for Keys and Seller Data for as long as the Partner holds them.

## 15. Disclaimers

15.1 THE API, THE SANDBOX, THE DOCUMENTATION AND THE SERVICE ARE PROVIDED ON AN "AS IS" AND "AS AVAILABLE" BASIS. TO THE MAXIMUM EXTENT PERMITTED BY LAW, TEEBOX DISCLAIMS ALL WARRANTIES, EXPRESS OR IMPLIED, INCLUDING MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, NON-INFRINGEMENT, AND ANY WARRANTY REGARDING THE QUALITY, AUTHENTICITY, OR LEGALITY OF ITEMS LISTED BY SELLERS.

15.2 Without limiting section 15.1, TeeBox does not warrant that the API will be uninterrupted, timely, secure or error-free; that a listing will be accepted, stay live, be seen or sell; that data returned by the API is complete or current; or that a Seller is who they say they are or has the right to sell an item.

15.3 TeeBox is a venue. It is not a party to a sale between a buyer and a Seller, and it is not a party to the Partner's agreement with a Seller. TeeBox is not responsible for a sale of the same item on two marketplaces.

## 16. Limitation of liability

16.1 TO THE MAXIMUM EXTENT PERMITTED BY LAW, TEEBOX'S TOTAL AGGREGATE LIABILITY ARISING OUT OF OR RELATING TO THESE PARTNER TERMS OR THE API IS LIMITED TO THE GREATER OF (a) THE FEES THE PARTNER PAID TO TEEBOX UNDER THESE PARTNER TERMS IN THE 12 MONTHS PRECEDING THE EVENT GIVING RISE TO THE CLAIM, OR (b) ONE HUNDRED U.S. DOLLARS ($100).

16.2 TEEBOX IS NOT LIABLE FOR INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES, OR FOR LOST PROFITS, DATA, OR GOODWILL.

16.3 The Partner's liability is not limited for: its duties under section 17 (indemnity); breach of section 3 (keys and security), section 8 (data) or section 14 (confidentiality); or its fraud or wilful misconduct.

16.4 Nothing in these Partner Terms limits liability that cannot be limited by law.

## 17. Indemnity

17.1 The Partner agrees to defend, indemnify, and hold harmless TeeBox, its officers, directors, employees, and agents from and against any claims, liabilities, damages, losses, and expenses (including reasonable attorneys' fees) arising out of or in any way connected with:

  (a) the Tool, or the Partner's use of the API;

  (b) anything the Tool created, changed or ended on TeeBox without the Seller's instruction;

  (c) content the Tool sent to TeeBox that the Seller did not supply or approve, including content the Tool generated;

  (d) the Partner's breach of these Partner Terms or of applicable law;

  (e) a security incident affecting Keys or Seller Data in the Partner's or its service providers' systems;

  (f) a dispute between the Partner and a Seller; or

  (g) a claim that the Tool infringes a third party's rights.

17.2 TeeBox will tell the Partner of a claim promptly, let the Partner control the defence with counsel reasonably acceptable to TeeBox, and give reasonable help at the Partner's cost. The Partner will not settle a claim in a way that admits fault by TeeBox or imposes a duty on TeeBox without TeeBox's written consent. TeeBox may join the defence with its own counsel at its own cost.

## 18. Governing law and disputes

18.1 **Governing law.** These Partner Terms are governed by the laws of the State of Illinois, without regard to its conflict-of-laws principles.

18.2 **Talk first.** Before starting a proceeding, a party will send the other a written notice describing the dispute, and the parties will try in good faith to resolve it for 30 days.

18.3 **Arbitration.** Any dispute, claim, or controversy arising out of or relating to these Partner Terms or the API that is not resolved under section 18.2 will be resolved by binding individual arbitration administered by the American Arbitration Association ("AAA") under its Commercial Arbitration Rules then in effect, and judgment on the award may be entered in any court of competent jurisdiction. The seat of arbitration will be Cook County, Illinois, and the arbitration will be conducted in English. Each party will bear its own costs except as otherwise required by the AAA rules.

18.4 **No class or representative proceedings.** Disputes will be brought only in a party's individual capacity and not as a plaintiff or class member in any purported class, consolidated, or representative proceeding. The arbitrator may not consolidate the claims of multiple parties.

18.5 **Court relief.** Either party may ask a court for an injunction or other urgent relief to protect its Keys, Confidential Information, Seller Data or intellectual property, without first following sections 18.2 and 18.3.

18.6 **Courts.** Subject to the arbitration agreement above, any judicial proceeding permitted under these Partner Terms will be brought exclusively in the state or federal courts located in Cook County, Illinois, and the parties consent to the personal jurisdiction of those courts.

## 19. Notices

19.1 **To TeeBox.** Legal notices: legal@teeboxmarket.com, with a copy by post to TeeBox Market LLC, 16649 Oak Park Ave, Ste H #1160, Tinley Park, IL 60477, USA. Security notices under sections 3.6 and 3.7: legal@teeboxmarket.com.

19.2 **To the Partner.** TeeBox sends notices to the contact email the Partner gave when it was approved, or a later one the Partner has given in writing.

19.3 A notice by email is given when sent, unless the sender receives a delivery failure. The Partner agrees that notices and other communications TeeBox sends electronically satisfy any legal requirement that they be in writing.

## 20. General

20.1 **Assignment.** The Partner may not assign or transfer these Partner Terms or a Partner Key, including by merger, sale of the Tool or change of control, without TeeBox's prior written consent. TeeBox may assign these Partner Terms to an affiliate or to a successor to its business. An assignment that breaks this section is void.

20.2 **Independent parties.** The parties are independent contractors. "Partner" is a label only. Nothing here creates a partnership, joint venture, agency, franchise or employment relationship, and neither party may bind the other.

20.3 **No exclusivity.** TeeBox may approve other tools, including ones that compete with the Tool, and may build its own. The Partner may integrate with other marketplaces.

20.4 **No third-party beneficiaries.** These Partner Terms give no rights to anyone but the parties, except that the persons named in section 17.1 may rely on section 17. Sellers are not third-party beneficiaries.

20.5 **Severability.** If any provision of these Partner Terms is held to be invalid or unenforceable, that provision will be enforced to the maximum extent permitted by law and the remaining provisions will remain in full force and effect.

20.6 **Waiver.** A failure to enforce a provision is not a waiver of it.

20.7 **Events outside a party's control.** Neither party is liable for a delay or failure caused by events beyond its reasonable control. This does not excuse the Partner's duties under sections 3 and 8.

20.8 **Entire agreement.** These Partner Terms, the TeeBox Policies as they apply to the Partner's use of the API, and, where the Partner has agreed to it, the Sandbox beta agreement, are the whole agreement between the parties about the API and replace earlier discussions and emails about it. If they conflict, the order is: these Partner Terms; the Sandbox beta agreement (for the Sandbox only); the TeeBox Policies; the Documentation.

20.9 **Acceptance record.** When the Partner accepts these Partner Terms by clicking to accept them on the TeeBox application form, TeeBox records the name of the person who accepted, the Partner's name, the version accepted and the time. That record has the same effect as a signature.

---

# Part 2. Seller connection terms

Version: 2026-12-03. These are short terms for a TeeBox seller who connects a listing tool on the Connected tools page. They add to, and do not replace, the TeeBox Terms of Service.

1. **What connecting does.** When you connect a listing tool, you let that tool create listings on TeeBox for you, edit and end your listings, and see your listings and whether they have sold. This covers all of your TeeBox listings, including ones you made yourself in TeeBox.

2. **What a tool can never do.** A connected tool cannot see your orders, buyers or messages, cannot see payout amounts, balances or bank details, cannot take or refund payments, and cannot agree to TeeBox's terms for you. You confirm that you are 18 or older and agree to the Seller Terms yourself, in TeeBox.

3. **A few things the tool does see.** So that it can work, the tool also sees whether your payouts are set up (yes or no only, never amounts, balances or bank details), your TeeBox display name, whether your account can list right now, and how many listings you may create today.

4. **Your key.** Connecting creates a key for that one tool. Paste it only into that tool. We show it once. Do not share it with anyone else. If you think someone else has it, disconnect the tool; you can connect it again to get a new key. Each tool has one key at a time, so connecting again replaces the old one.

5. **You stay responsible for your listings.** Listings a tool creates or changes for you are your listings. The TeeBox Terms of Service and Acceptable Use Policy apply to them exactly as if you had made them yourself, including the rules on accurate descriptions, real photos of the actual item and prohibited items. They go through the same checks as any other listing, and TeeBox may hold, refuse or remove them.

6. **Daily limits.** New listings from connected tools and CSV uploads share one daily limit on your account.

7. **Selling in more than one place.** If you list the same item on other marketplaces, it is up to you and your tool to end the TeeBox listing promptly when the item sells elsewhere. If a TeeBox buyer buys an item you no longer have, the Refund and Returns Policy applies.

8. **Disconnecting.** You can disconnect a tool at any time on the Connected tools page. It stops working right away. Listings it already created stay on TeeBox as yours until you end them. Disconnecting does not delete what the tool has already copied to its own systems; TeeBox requires its tool partners to delete it, and you can also ask the tool directly.

9. **When TeeBox disconnects.** We may pause or remove a tool, or end your connection, at any time, for example if we think a key is at risk. If you change or reset your password or we sign your account out for security, your connections made before that are ended and you will need to connect again.

10. **The tool is not TeeBox.** Connected tools are run by other companies. TeeBox does not operate, endorse or guarantee them, and is not responsible for what a tool does with your instruction or for the tool's own terms, fees or handling of your information. Your use of a tool is between you and that company. Your information held by TeeBox is covered by the TeeBox Privacy Policy.

11. **Everything else.** These terms are part of the TeeBox Terms of Service, which continue to apply, including the sections on disputes, arbitration and governing law.

---

# Part 3. Sandbox beta agreement

Version: 2026-12-03. Between TeeBox Market LLC ("TeeBox") and the company that accepts it ("Tester").

1. **What this covers.** TeeBox gives the Tester test keys (prefixes `pk_test_` and `sk_conn_test_`) for the sandbox of the TeeBox Seller API, so the Tester can build and test a listing tool. This agreement does not give access to the live API, and getting sandbox access is not approval as a live partner.

2. **Test keys.** Test keys are confidential. Keep them on your own servers, do not share or publish them, and tell TeeBox at support@teeboxmarket.com within 24 hours if one may have leaked. TeeBox may replace or disable test keys at any time.

3. **Fake data only.** The sandbox holds only fake sellers and fake listings. Send only invented test data. Do not send real personal information, real customer listings, real seller account details or anything confidential to a third party. Photo links are checked for their form only and are returned as sent; nothing is downloaded. Sandbox listings have no public page, cannot be bought, and trigger no emails.

4. **Not the real thing.** The sandbox differs from the live API: text is not moderated, photos are not fetched or scanned, and a test call stands in for a sale. Passing in the sandbox does not mean a request will be accepted on the live API.

5. **No reliance.** The sandbox is provided "as is" and "as available", without warranties of any kind. It may change, break, be reset or be withdrawn at any time without notice. TeeBox may delete sandbox data at any time. Do not rely on the sandbox, its limits or its data for anything but testing. The same request limits as the live API apply unless TeeBox says otherwise, and TeeBox may change them at any time.

6. **Acceptable use.** Use the sandbox only to build and test your tool. Do not use test keys to probe, load-test or attack TeeBox, to reach anything outside the sandbox, or to get around a limit.

7. **Feedback.** If you give TeeBox comments or suggestions about the API, TeeBox may use them freely, without payment or credit, and you will not claim any right in what TeeBox builds from them.

8. **Unreleased features.** Anything about the API that TeeBox has not made public, including features, plans, timing, limits and anything TeeBox tells you in confidence, is TeeBox's confidential information. Do not disclose it, and use it only for testing, for as long as it stays non-public and in any case for 2 years after this agreement ends. What is published at teeboxmarket.com/developers is not confidential.

9. **Publicity.** Do not announce a TeeBox integration, or use the TeeBox name or logo to promote your tool, until TeeBox has approved you for the live API in writing.

10. **Ending.** Either side may end this agreement at any time, for any reason, by email. TeeBox may disable test keys without notice. When it ends, stop using the sandbox and delete the test keys. Sections 5, 7, 8, 11 and 12 continue.

11. **Liability.** To the maximum extent permitted by law, TeeBox is not liable for any loss arising from the sandbox or this agreement, and in any case its total liability is limited to one hundred U.S. dollars ($100). TeeBox is not liable for indirect, incidental, special, consequential or punitive damages, or for lost profits, data or goodwill.

12. **Law.** This agreement is governed by the laws of the State of Illinois, without regard to its conflict-of-laws principles. Any proceeding will be brought exclusively in the state or federal courts located in Cook County, Illinois, and the parties consent to the personal jurisdiction of those courts.

13. **Whole agreement.** This is the whole agreement about the sandbox. If the Tester later accepts the Partner API Terms of Use, those terms apply to the live API and this agreement keeps applying to the sandbox.

The Tester accepts this agreement by clicking to accept it on the TeeBox application form, or by using test keys. TeeBox records the name of the person who accepted, the Tester's name, the version and the time.

---
