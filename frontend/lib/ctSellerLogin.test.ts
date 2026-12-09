import assert from "node:assert/strict";
import test from "node:test";

import {
  CT_SELLER_LOGIN_URL,
  cancelCtSellerLoginWindow,
  ctSellerNeedsPasscode,
  revealCtSellerLogin
} from "./ctSellerLogin.ts";

test("a one-time passcode message opens CT Seller", () => {
  assert.equal(ctSellerNeedsPasscode("CT Seller needs a one-time code."), true);
  assert.equal(ctSellerNeedsPasscode("Get your one-time passcode (OTP)"), true);
  assert.equal(ctSellerNeedsPasscode("Could not connect"), false);
});

test("the reserved tab is sent to the CT Seller sign-in page", () => {
  const popup = {
    location: { href: "about:blank" },
    closed: false,
    focused: false,
    focus() {
      this.focused = true;
    }
  };
  assert.equal(revealCtSellerLogin(popup), true);
  assert.equal(popup.location.href, CT_SELLER_LOGIN_URL);
  assert.equal(popup.focused, true);
});

test("a blank reserved tab is closed when no passcode is needed", () => {
  let closed = false;
  const popup = {
    location: { href: "about:blank" },
    closed: false,
    close() {
      closed = true;
    }
  };
  cancelCtSellerLoginWindow(popup);
  assert.equal(closed, true);
});
