import { test } from "node:test";
import assert from "node:assert/strict";
import { categoryOf, query, shapeStock, sizePrices, summarise, trendingSkus } from "../catalogueAdd.js";

const fields = { "Offer Method": "Firm Range", "Offer Margin": 10, "Margin Method": "Percentage", "Minimum Margin (%)": 0.2, "Min Margin Amount": 20 };

test("a size is 48h or 3-5 days, and the 48h pair is the one offered", () => {
  const p = shapeStock({ sku: "u9060 hsc", name: "New Balance 9060 Rich Oak", sizes: [
    { s: "42", f: true, n: 1, a: 150, v: "MARGIN" },
    { s: "42", f: false, n: 2, a: 120, v: "MARGIN" },
    { s: "43", f: false, n: 1, a: 130, v: "MARGIN" }
  ] });
  assert.equal(p.sku, "U9060HSC");
  assert.equal(p.model, "New Balance 9060");
  const item = summarise(p, fields);
  assert.equal(item.sizes_48h, 1);
  assert.equal(item.sizes_slow, 1);
  assert.equal(item.pairs, 4);
  // Size 42 is offered from its 48h pair (150), not the cheaper 3-5 day one (120).
  const forty2 = sizePrices(p.sizes[0], fields).lojiq, forty3 = sizePrices(p.sizes[1], fields).lojiq;
  assert.ok(forty2 > forty3);
  assert.equal(item.lojiq_from, forty3);
  assert.ok(item.selling_from > item.lojiq_from);
});

test("clothing is told apart by letter sizes or the name", () => {
  assert.equal(categoryOf("Fear of God Essentials Hoodie", ["S", "M"]), "clothing");
  assert.equal(categoryOf("Nike Dunk Low", ["42"]), "shoes");
  assert.equal(categoryOf("Some Tee", []), "clothing");
});

const item = (sku, model, extra = {}) => ({ sku, name: sku, brand: "Nike", model, category: "shoes", sizes_48h: 1, sizes_slow: 0, selling_from: 100, is_new: false, ...extra });

test("models stay together, five each until a model is chosen, unknown models last", () => {
  const items = [
    ...Array.from({ length: 8 }, (_, i) => item("V" + i, "Vomero 5", { score: 50 - i })),
    item("X1", "", { score: 99 }),
    item("D1", "Dunk Low", { score: 60 })
  ];
  const all = query(items, { group: true, sort: "popular" });
  assert.deepEqual(all.items.map((i) => i.sku), ["D1", "V0", "V1", "V2", "V3", "V4", "X1"]);
  assert.equal(all.total, 10);
  assert.equal(all.listed, 7);
  assert.equal(all.items[1].model_count, 8);

  const one = query(items, { group: true, model: "Vomero 5" });
  assert.equal(one.items.length, 8);
  assert.deepEqual(one.models.map((m) => m.name), ["Dunk Low", "Vomero 5"]);
});

test("filters: search on every word, 48h only, minimum sizes", () => {
  const items = [item("A", "Dunk Low", { name: "Nike Dunk Low Panda" }), item("B", "Dunk Low", { name: "Nike Dunk Low Grey", sizes_48h: 0, sizes_slow: 3 })];
  assert.deepEqual(query(items, { search: "dunk panda" }).items.map((i) => i.sku), ["A"]);
  assert.deepEqual(query(items, { fast: true }).items.map((i) => i.sku), ["A"]);
  assert.deepEqual(query(items, { minSizes: 3 }).items.map((i) => i.sku), ["B"]);
});

test("trending: network scores and the store's own list, never what it carries", () => {
  const scores = new Map([["A", 40], ["B", 10], ["C", 20]]);
  const list = trendingSkus({ scores, suggestions: [{ sku: "d", score: 35 }], have: new Set(["C"]) });
  assert.deepEqual(list, ["A", "D"]);
});
