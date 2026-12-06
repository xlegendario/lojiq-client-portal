/*
 * storeCost, copied unchanged from shopify-active-product-sync
 * desiredListings.js (882c995): what a store pays us for a consignment pair.
 * Change it there first, then copy it here.
 */
import { storeVatRate } from "./storePricing.js";

const GRID = 2.5;

function num(value) {
  const parsed = Number(Array.isArray(value) ? value[0] : value);

  return Number.isFinite(parsed) ? parsed : 0;
}

// The same, but keeping the difference between "zero" and "not filled in".
function maybeNum(value) {
  const raw = Array.isArray(value) ? value[0] : value;

  if (raw === null || raw === undefined || raw === "") return null;

  const parsed = Number(raw);

  return Number.isFinite(parsed) ? parsed : null;
}

function text(value) {
  return String((Array.isArray(value) ? value[0] : value) ?? "").trim();
}


/*
 * What the store pays us for a consignment pair.
 *
 * Lifted from getStoreConsignmentShopPrice in the portal, deliberately
 * unchanged, so a pair costs a store the same here as it does in the Lojiq
 * shop. A store that finds one price on its own shelf and another in the shop
 * stops trusting both.
 *
 * The order matters. The ask first, bare. Then our mark-up, capped. Then, on
 * margin goods, that mark-up grossed up by 1.21, because there is no VAT to
 * reclaim on them and a flat ten would otherwise earn us less than the same
 * ten on a VAT21 pair. Then the same 2.50 grid the offer side rounds to, so
 * the shop can never quietly undercut our own offer. Only then VAT, and only
 * for the types that carry it.
 *
 * TWO numbers come back, and mixing them up is the trap this branch is most
 * likely to fall into. `net` is what the pair costs before VAT, which is the
 * scale the margin gate works in - the Airtable formula divides the room by
 * one plus the rate for exactly this reason. `gross` is what the invoice
 * says, VAT and all.
 *
 * Feeding `gross` into the gate looks harmless and is not: on a VAT21 pair it
 * counts the tax twice and asks the store for a fifth more than it needs to,
 * which is a pair that quietly never gets listed. I did it that way first.
 * Margin goods carry no VAT, so there the two are the same number.
 */
export function storeCost({ ask, vatType, merchantFields, inventoryType = "all" }) {
  const bare = num(ask);

  if (bare <= 0) return null;

  const type = text(vatType).toUpperCase().replace(/\s/g, "");
  const base = type === "VAT21" ? bare / 1.21 : bare;

  const method = text(merchantFields?.["Offer Method"]);
  const pct = num(merchantFields?.["Offer Percentage"]);
  const flat = maybeNum(merchantFields?.["Offer Margin"]);
  const cap = num(merchantFields?.["Margin Cap"]);

  let withMargin;

  if (method === "Firm Range") {
    /*
      FIXED - a mark-up of zero was read as no mark-up at all.

      The portal checks whether the number exists; this copy checked whether
      it was truthy, and nothing tells those apart until a store sets it to
      zero on purpose. UNION Amsterdam is our own shop, so Lojiq takes nothing
      on it, and every pair fell out of the list as "no margin configured".

      An empty field still refuses. A zero means zero: the store pays what the
      consignor asks.
    */
    if (flat === null) return null;

    withMargin = base + flat;
  } else if (pct > 0) {
    withMargin = Math.max(base + 10, base * (1 + pct) + 5);
  } else if (flat !== null && flat > 0) {
    withMargin = base + flat;
  } else {
    return null;
  }

  if (cap > 0) withMargin = Math.min(withMargin, base + cap);

  const earned = type === "MARGIN" ? base + (withMargin - base) * 1.21 : withMargin;
  const onGrid = Math.round(earned / GRID) * GRID;

  const net = Math.ceil(onGrid);

  const showsVat = inventoryType === "all" && type !== "MARGIN";

  if (!showsVat) return { net, gross: net };

  /*
    No rate, no invoice. The gate needs it too, so guessing here would only
    move the wrong answer one step further along. Margin goods never reach
    this line, which is why a store without a rate can still be sold those.
  */
  const rate = storeVatRate(merchantFields);

  if (rate === null) return null;

  return { net, gross: Math.ceil(onGrid * (1 + rate)) };
}
