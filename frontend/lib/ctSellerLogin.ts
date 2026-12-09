/** CT Seller sign-in. The one-time passcode is completed on their page. */
export const CT_SELLER_LOGIN_URL = "https://seller.ctbids.com/";
export const CT_SELLER_LOGIN_WINDOW = "estate-ez-ctseller";

export function ctSellerNeedsPasscode(message: string): boolean {
  return /passcode|one-time|otp|\bmfa\b|\bcode\b/i.test(message || "");
}

type CtSellerPopup = {
  location: { href: string };
  closed: boolean;
  focus?: () => void;
  close?: () => void;
};

/** Open a blank tab during the click so the passcode page is not blocked later. */
export function reserveCtSellerLoginWindow(): Window | null {
  if (typeof window === "undefined") return null;
  return window.open("about:blank", CT_SELLER_LOGIN_WINDOW);
}

/** Point the reserved tab at CT Seller. Returns false when the browser blocked it. */
export function revealCtSellerLogin(popup: CtSellerPopup | null): boolean {
  if (popup && !popup.closed) {
    popup.location.href = CT_SELLER_LOGIN_URL;
    popup.focus?.();
    return true;
  }
  if (typeof window === "undefined") return false;
  const opened = window.open(CT_SELLER_LOGIN_URL, CT_SELLER_LOGIN_WINDOW);
  return Boolean(opened);
}

export function cancelCtSellerLoginWindow(popup: CtSellerPopup | null): void {
  if (!popup || popup.closed) return;
  try {
    const href = popup.location.href || "";
    if (href === "about:blank" || href.endsWith("/about:blank")) popup.close?.();
  } catch {
    // The tab already left our origin.
  }
}
