/*
 * Product Catalog > Add products.
 *
 * What a store can add from us, as one table it can search, filter, sort and
 * select from in bulk. Two views:
 *
 *   stock     everything we hold that the store does not carry yet
 *   trending  the weekly trend list for this store (store_trend_suggestions),
 *             with our stock on it where we have some
 *
 * Every product says how many sizes ship in 48h and how many in 3-5 business
 * days, what the store pays us for the cheapest pair ("Lojiq price") and what
 * it will sell for once added ("Selling price") - the same two numbers the
 * consignment push works with, from the same code (vendor/).
 *
 * The stock itself is the same for every store, so it is read once every ten
 * minutes (catalogue_stock_summary, about 1.5 s) and kept in memory. What
 * differs per store - what it carries already, its margins - is applied on
 * top of that copy for each request.
 */
import { modelFor } from "./vendor/models.js";
import { minimumSellingPrice } from "./vendor/storePricing.js";
import { storeCost } from "./vendor/storeCost.js";

const STOCK_TTL_MS = 10 * 60 * 1000;
const NEW_DAYS = 14;

// lead_time_days empty or at most 2 = 48h (the same rule as the push and the trend list).
const LETTER_SIZE = /^(xxs|xs|s|m|l|xl|xxl|xxxl|2xl|3xl|one size|os)$/i;
const CLOTHING_WORDS = /\b(hoodie|crewneck|sweater|sweatpants?|pants|shorts|t-shirt|tee|jacket|jersey|cap|beanie|socks|set|tracksuit|vest|top)\b/i;

export function normSku(value) {
  return String(value ?? "").toUpperCase().replace(/\s+/g, "");
}

export function categoryOf(name, sizes) {
  if (sizes.length && sizes.every((s) => LETTER_SIZE.test(String(s).trim()))) return "clothing";
  return CLOTHING_WORDS.test(String(name || "")) ? "clothing" : "shoes";
}

const sizeNumber = (size) => {
  const m = String(size).match(/^\s*(\d+(?:[.,]\d+)?)(?:\s+(\d)\/(\d))?/);
  if (!m) return null;
  return Number(m[1].replace(",", ".")) + (m[2] ? Number(m[2]) / Number(m[3]) : 0);
};

export function bySize(a, b) {
  const x = sizeNumber(a), y = sizeNumber(b);
  if (x !== null && y !== null) return x - y;
  if (x !== null) return -1;
  if (y !== null) return 1;
  return String(a).localeCompare(String(b));
}

/*
 * One product as we hold it: per size the cheapest 48h pair and the cheapest
 * 3-5 day pair. Sizes come from the summary as { s, f, n, a, v }: size,
 * fast?, pairs, ask, VAT type.
 */
export function shapeStock(row) {
  const sizes = new Map();

  for (const entry of row.sizes || []) {
    const size = String(entry.s ?? "").trim();
    if (!size) continue;
    const at = sizes.get(size) || { size, fast: null, slow: null };
    at[entry.f ? "fast" : "slow"] = { pairs: Number(entry.n) || 0, ask: Number(entry.a) || 0, vat: String(entry.v || "") };
    sizes.set(size, at);
  }

  const list = [...sizes.values()].sort((a, b) => bySize(a.size, b.size));

  return {
    sku: normSku(row.sku),
    name: String(row.name || "").trim(),
    brand: String(row.brand || "").trim(),
    picture: row.picture || "",
    firstSeen: row.first_seen ? Date.parse(row.first_seen) : null,
    model: modelFor(row.name) || "",
    category: categoryOf(row.name, list.map((s) => s.size)),
    sizes: list
  };
}

/*
 * The two prices of one size for this store, from the pair that is offered
 * first: the 48h one if there is one, else the 3-5 day one.
 *   lojiq   what the store pays us (the invoice, VAT and all)
 *   selling what the push puts in the shop for it
 */
/*
 * Many sizes share an ask, and the selling price walks the store's margin
 * ladder every time, so the answer is remembered per store and per ask.
 */
const priceMemo = new WeakMap();

export function sizePrices(size, merchantFields) {
  const pair = size.fast || size.slow;
  if (!pair || !(pair.ask > 0)) return { lojiq: null, selling: null };

  let memo = priceMemo.get(merchantFields);
  if (!memo) priceMemo.set(merchantFields, (memo = new Map()));

  const key = pair.ask + "|" + pair.vat;
  if (memo.has(key)) return memo.get(key);

  const cost = storeCost({ ask: pair.ask, vatType: pair.vat, merchantFields });
  const answer = cost
    ? { lojiq: cost.gross, selling: minimumSellingPrice({ buyingPrice: cost.net, vatType: pair.vat, merchantFields }) }
    : { lojiq: null, selling: null };

  memo.set(key, answer);
  return answer;
}

export function summarise(product, merchantFields, now = Date.now()) {
  let fastSizes = 0, slowSizes = 0, pairs = 0, lojiqFrom = null, sellingFrom = null;

  for (const size of product.sizes) {
    if (size.fast) fastSizes += 1;
    else if (size.slow) slowSizes += 1;
    pairs += (size.fast?.pairs || 0) + (size.slow?.pairs || 0);

    const { lojiq, selling } = sizePrices(size, merchantFields);
    if (lojiq !== null && (lojiqFrom === null || lojiq < lojiqFrom)) lojiqFrom = lojiq;
    if (selling !== null && (sellingFrom === null || selling < sellingFrom)) sellingFrom = selling;
  }

  return {
    sku: product.sku,
    name: product.name || product.sku,
    brand: product.brand,
    model: product.model,
    category: product.category,
    picture: product.picture,
    sizes_48h: fastSizes,
    sizes_slow: slowSizes,
    pairs,
    lojiq_from: lojiqFrom,
    selling_from: sellingFrom,
    is_new: product.firstSeen !== null && now - product.firstSeen < NEW_DAYS * 86400000,
    first_seen: product.firstSeen
  };
}

/*
 * Filter, sort, group per model and page one list.
 *
 * Grouping happens after sorting: a model sits where its best product would
 * have been, with its other products right under it, so "best sellers first"
 * still holds and every model reads as one block.
 */
export function query(items, opts) {
  const search = String(opts.search || "").trim().toLowerCase();
  const words = search ? search.split(/\s+/) : [];

  const keep = (item, skip) =>
    (!words.length || words.every((w) => (item.sku + " " + item.name + " " + item.model + " " + item.brand).toLowerCase().includes(w))) &&
    (skip === "brand" || !opts.brand || item.brand.toLowerCase() === String(opts.brand).toLowerCase()) &&
    (skip === "model" || !opts.model || item.model === opts.model) &&
    (!opts.category || item.category === opts.category) &&
    (!opts.fast || item.sizes_48h > 0) &&
    (!opts.fresh || item.is_new) &&
    (!(opts.minSizes > 0) || item.sizes_48h + item.sizes_slow >= opts.minSizes);

  const count = (field, skip) => {
    const map = new Map();
    for (const item of items) if (item[field] && keep(item, skip)) map.set(item[field], (map.get(item[field]) || 0) + 1);
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, n]) => ({ name, n }));
  };

  const rows = items.filter((item) => keep(item));

  const score = (i) => Number(i.score || 0);
  const sorters = {
    popular: (a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || score(b) - score(a) || (b.sizes_48h + b.sizes_slow) - (a.sizes_48h + a.sizes_slow),
    sizes: (a, b) => (b.sizes_48h + b.sizes_slow) - (a.sizes_48h + a.sizes_slow) || b.sizes_48h - a.sizes_48h,
    new: (a, b) => (b.first_seen || 0) - (a.first_seen || 0),
    price: (a, b) => (a.selling_from ?? 1e9) - (b.selling_from ?? 1e9)
  };
  rows.sort((a, b) => (sorters[opts.sort] || sorters.popular)(a, b) || a.name.localeCompare(b.name));

  let ordered = rows;
  if (opts.group) {
    // Products whose model we do not recognise come last, as one block.
    const blocks = new Map();
    const rest = [];
    for (const item of rows) {
      if (!item.model) { rest.push(item); continue; }
      if (!blocks.has(item.model)) blocks.set(item.model, []);
      blocks.get(item.model).push(item);
    }
    /*
      Without a model chosen, a model shows its best few products and a
      "show all" - otherwise the biggest model fills the whole page.
    */
    const cap = opts.model ? Infinity : Number(opts.perModel) || 5;
    // Models the store opened in place ("Show all") come whole.
    const open = new Set([].concat(opts.expand || []).map(String));
    ordered = [...blocks.entries()]
      .flatMap(([model, block]) => block.slice(0, open.has(model) ? Infinity : cap).map((item) => ({ ...item, model_count: block.length })))
      .concat(rest.map((item) => ({ ...item, model_count: rest.length })));
  }

  const limit = Math.min(Math.max(Number(opts.limit) || 60, 1), 200);
  const offset = Math.max(Number(opts.offset) || 0, 0);

  return {
    total: rows.length,
    listed: ordered.length,
    brands: count("brand", "brand"),
    models: count("model", "model"),
    items: ordered.slice(offset, offset + limit)
  };
}

/*
 * The shared copy of our stock. One read at a time; a failed read keeps the
 * previous copy rather than emptying the page.
 */
export function createStockCache(read, ttl = STOCK_TTL_MS) {
  let products = null, at = 0, pending = null;

  return async function stock() {
    if (products && Date.now() - at < ttl) return products;
    if (!pending) {
      pending = read()
        .then((rows) => { products = (rows || []).map(shapeStock).filter((p) => p.sku); at = Date.now(); return products; })
        .catch((err) => { if (products) return products; throw err; })
        .finally(() => { pending = null; });
    }
    return pending;
  };
}

/* Any shared read, kept for a while (the weekly network scores, for one). */
export function cachedRead(read, ttl = STOCK_TTL_MS) {
  let value = null, at = 0, pending = null;

  return async function get() {
    if (value && Date.now() - at < ttl) return value;
    if (!pending) {
      pending = read()
        .then((v) => { value = v; at = Date.now(); return v; })
        .catch((err) => { if (value) return value; throw err; })
        .finally(() => { pending = null; });
    }
    return pending;
  };
}

/*
 * The Trending view: every style that sells across the network (score 15 or
 * more: about 700 styles, against 220 at the trend job's 30) and that the store does not carry - the
 * ones we hold and the ones we would source. Best first.
 */
export const TREND_MIN_SCORE = 15;

export function trendingSkus({ scores, suggestions, have }) {
  const skus = new Map();
  for (const [sku, score] of scores) if (score >= TREND_MIN_SCORE && !have.has(sku)) skus.set(sku, score);
  for (const row of suggestions) {
    const sku = normSku(row.sku);
    if (sku && !have.has(sku)) skus.set(sku, Math.max(skus.get(sku) || 0, Number(row.score) || 0));
  }
  return [...skus.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([sku]) => sku);
}
