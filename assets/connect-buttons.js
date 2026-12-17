// The "connect your store" buttons and cards. One place, so every page shows the same ones.
//
// SHOPIFY_LOGO: Shopify's own Shopping Bag file, unchanged. To go back to plain text everywhere
// (button and card), set it to ''. That is the only change needed.
export const SHOPIFY_LOGO = '/assets/brand-logos/shopify-glyph.svg';

// eBay's own "Sign in with eBay" button files (Light, large, default and hover), unchanged, from the package at
// developer.ebay.com/develop/sign-in-with-ebay. Only ever scaled with the proportions kept (344 x 48).
const EBAY = '/assets/ebay-signin/light-large-';
const set = (s) => `${EBAY}${s}.png 1x, ${EBAY}${s}@2x.png 2x, ${EBAY}${s}@3x.png 3x`;

const CSS = `.cs-btn{display:block;width:100%;max-width:344px;aspect-ratio:344/48;min-height:0;padding:0;margin:14px 0 0;border:0;border-radius:0;background:none;cursor:pointer;font:inherit}
.cs-btn:disabled{opacity:.5;cursor:default}
.cs-btn:focus-visible{outline:3px solid #c5a253;outline-offset:2px}
.cs-ebay img{display:block;width:100%;height:100%}.cs-ebay .h{display:none}
@media (hover:hover){.cs-ebay:not(:disabled):hover .d{display:none}.cs-ebay:not(:disabled):hover .h{display:block}.cs-shopify:not(:disabled):hover{border-color:#111820}}
.cs-shopify{display:flex;align-items:center;justify-content:center;gap:14px;background:#fff;border:1px solid #c7c7c7;color:#111820;font-size:16px;font-weight:400}
.cs-shopify img{height:25px;width:auto;display:block}
.cs-line{margin:8px 0 0;color:#5d665f;font-size:.9rem}
.cs-head{display:flex;align-items:center;gap:12px}.cs-head a{display:block;line-height:0;border-radius:4px}.cs-head img{height:30px;width:auto;display:block}`;

function css() {
  if (document.getElementById('cs-css')) return;
  document.head.append(Object.assign(document.createElement('style'), { id: 'cs-css', textContent: CSS }));
}
const el = (tag, props, ...kids) => { const n = Object.assign(document.createElement(tag), props || {}); n.append(...kids.filter(Boolean)); return n; };
const line = (t) => el('p', { className: 'cs-line', textContent: t });

/** eBay's button. The picture carries the words, so the button needs no other text. */
export function ebayButton(onclick) {
  css();
  return el('button', { type: 'button', className: 'cs-btn cs-ebay', onclick },
    el('img', { className: 'd', src: EBAY + 'default.png', srcset: set('default'), width: 344, height: 48, alt: 'Sign in with eBay' }),
    el('img', { className: 'h', src: EBAY + 'hover.png', srcset: set('hover'), width: 344, height: 48, alt: 'Sign in with eBay' }));
}
export function shopifyButton(onclick) {
  css();
  return el('button', { type: 'button', className: 'cs-btn cs-shopify', onclick },
    SHOPIFY_LOGO && el('img', { src: SHOPIFY_LOGO, alt: '' }), el('span', { textContent: 'Connect Shopify' }));
}
/** A card heading. Shopify asks that its logo link to shopify.com. */
export function shopifyHeading(text) {
  css();
  return el('div', { className: 'cs-head' },
    SHOPIFY_LOGO && el('a', { href: 'https://www.shopify.com', target: '_blank', rel: 'noopener' }, el('img', { src: SHOPIFY_LOGO, alt: 'Shopify' })),
    el('h2', { textContent: text || 'Shopify' }));
}
export const ebayCard = (onclick) => el('section', { className: 'card' }, el('h2', { textContent: 'eBay' }), ebayButton(onclick), line('Sync your eBay listings to TeeBox'));
export const shopifyCard = (onclick) => el('section', { className: 'card' }, shopifyHeading(), shopifyButton(onclick), line('Sync your Shopify store to TeeBox'));
