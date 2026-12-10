/*
 * Every size of a product on Add products, with the price it gets in the
 * store's shop.
 *
 * Sizes we hold keep the price of our pair (sizePrices). Every other size is
 * "Sourced on order": the page still gets it, priced the way the sync prices
 * a page for a size we hold none of (shopify-active-product-sync
 * pagePrices.js) - the market's cheapest fresh cost plus the store's
 * margins. A size the market has no fresh cost for has no price yet.
 */
import { allowedSources, outlierKeys, priceSize, readOwnBands } from "./vendor/autoprice.js";
import { normalizeSize } from "./vendor/sizes.js";
import { STORE_MARGINS } from "./vendor/storePricing.js";

// "42 2/3" -> 42.67, for putting sizes in order.
function sizeOrder(size) {
  const m = String(size).match(/^(\d+(?:\.\d+)?)(?:\s+(\d)\/(\d))?/);
  if (!m) return Infinity;
  return Number(m[1]) + (m[2] ? Number(m[2]) / Number(m[3]) : 0);
}

/*
 * The margins a page is priced with, as pagePrices.js picks them: the ones
 * the store saved for its Lojiq Stock (on the fields as STORE_MARGINS), else
 * its autopricing bands when it has the subscription, else none - and then
 * the Merchants Firm Range.
 */
export function pageBands(merchantFields, autopricingBands) {
  const injected = readOwnBands(merchantFields?.[STORE_MARGINS]);
  if (injected.length) return injected;

  const own = merchantFields?.["Autopricing?"] ? readOwnBands(autopricingBands) : [];
  return own.length ? own : null;
}

/*
 * held: [{ size, pairs, delivery, lojiq_price, selling_price }] - our stock.
 * marketSizes: the EU sizes the market lists for the product.
 * prices: market_prices rows { size, source, cost, observed_at }.
 */
export function allSizes({ held = [], marketSizes = [], prices = [], merchantFields, bands = null, now = new Date() }) {
  const rows = new Map();

  for (const h of held) rows.set(normalizeSize(h.size) || h.size, { ...h, sourced: false });

  const seen = new Map();
  for (const r of prices) {
    const key = normalizeSize(r.size);
    if (!key) continue;
    if (!seen.has(key)) seen.set(key, {});
    seen.get(key)[r.source] = { cost: Number(r.cost), observedAt: r.observed_at };
  }

  // Fake asks far above the product's other sizes get no price (outlierKeys).
  const outliers = outlierKeys(new Map([...seen].map(([k, v]) => ["P|" + k, v])), { now, sources: allowedSources(merchantFields) });

  for (const size of [...marketSizes, ...seen.keys()]) {
    const key = normalizeSize(size);
    if (!key || rows.has(key)) continue;

    const decided = seen.has(key)
      ? priceSize({ observations: seen.get(key), merchantFields, ownBands: bands, outlier: outliers.has("P|" + key), now })
      : null;
    const open = decided?.status === "open" && decided.price > 0;

    rows.set(key, {
      size: key,
      pairs: 0,
      delivery: null,
      sourced: true,
      lojiq_price: open && decided.basis > 0 ? Math.round(decided.basis * 100) / 100 : null,
      selling_price: open ? decided.price : null
    });
  }

  return [...rows.values()].sort((a, b) => sizeOrder(a.size) - sizeOrder(b.size));
}
