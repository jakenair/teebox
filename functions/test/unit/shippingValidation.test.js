"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isPoBoxAddress,
  isNonContiguousUsState,
  validateCheckoutShippingAddress,
} = require("../../lib/shippingValidation");

test("isPoBoxAddress catches PO Box variants without false positives", () => {
  assert.equal(isPoBoxAddress({line1: "PO Box 123"}), true);
  assert.equal(isPoBoxAddress({line1: "P.O. Box 456"}), true);
  assert.equal(isPoBoxAddress({line1: "p o box 9"}), true);
  assert.equal(isPoBoxAddress({line1: "Post Office Box 77"}), true);
  assert.equal(isPoBoxAddress({line1: "123 Main St", line2: "PO Box 4"}), true);
  assert.equal(isPoBoxAddress({address: {line1: "POB 88"}}), true);

  assert.equal(isPoBoxAddress({line1: "123 Boxwood Ln"}), false);
  assert.equal(isPoBoxAddress({line1: "456 Boxelder Drive"}), false);
  assert.equal(isPoBoxAddress({line1: "789 Oak Ave Apt 2B"}), false);
});

test("validateCheckoutShippingAddress blocks PO Box and AK/HI for clubs, bags, shafts", () => {
  for (const cat of ["clubs", "bags", "shafts"]) {
    const po = validateCheckoutShippingAddress({cat}, {line1: "PO Box 12", state: "TX"});
    assert.equal(po.ok, false);
    assert.equal(po.code, "po_box_not_supported");

    const ak = validateCheckoutShippingAddress({cat}, {line1: "100 Glacier Hwy", state: "AK"});
    assert.equal(ak.ok, false);
    assert.equal(ak.code, "non_contiguous_oversize");

    const hi = validateCheckoutShippingAddress({cat}, {address: {line1: "200 Aloha Way", state: "hi"}});
    assert.equal(hi.ok, false);
    assert.equal(hi.code, "non_contiguous_oversize");

    const ok = validateCheckoutShippingAddress({cat}, {line1: "100 Main St", state: "IL"});
    assert.equal(ok.ok, true);
  }
});

test("validateCheckoutShippingAddress allows PO Box and AK/HI for small USPS categories", () => {
  for (const cat of ["apparel", "headcovers", "accessories", "balls", "shoes"]) {
    assert.equal(validateCheckoutShippingAddress({cat}, {line1: "PO Box 12", state: "AK"}).ok, true);
    assert.equal(validateCheckoutShippingAddress({cat}, {line1: "200 Aloha Way", state: "HI"}).ok, true);
  }
  assert.equal(isNonContiguousUsState({state: "AK"}), true);
  assert.equal(isNonContiguousUsState({state: "CA"}), false);
});
