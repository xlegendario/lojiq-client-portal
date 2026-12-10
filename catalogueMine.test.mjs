import test from "node:test";
import assert from "node:assert/strict";
import { sortMine } from "./catalogueMine.js";

const row = (id, name, brand, status = "active", sku = id) => ({ shopify_product_id: id, sku, name, brand, status });

test("active first, then brand, then model, products without a model last in their brand", () => {
  const { rows, total, active } = sortMine([
    row("1", "Jordan 4 Retro Black Cat", "Jordan"),
    row("2", "adidas Campus 00s Ambient Sky", "adidas"),
    row("3", "adidas Ballerina Bad Bunny Black", "adidas"),
    row("4", "adidas Campus 00s Bark Brown", "adidas"),
    row("5", "Nike Dunk Low Panda", null),
    row("6", "Old draft", "Nike", "inactive"),
    row("7", "Something", null)
  ]);
  assert.equal(total, 7);
  assert.equal(active, 6);
  assert.deepEqual(rows.map((r) => r.brand_group), ["Adidas", "Adidas", "Adidas", "Jordan", "Nike", "", "Nike"]);
  const adidas = rows.filter((r) => r.brand_group === "Adidas");
  assert.equal(adidas[adidas.length - 1].model === "" || adidas.every((r) => r.model), true);
  assert.equal(rows[rows.length - 1].shopify_product_id, "6");
});

test("search, status and our stock filter", () => {
  const all = [row("1", "Nike Dunk", "Nike", "active", "DD1391-100"), row("2", "UGG Tasman", "UGG", "inactive", "5950-CHE")];
  assert.equal(sortMine(all, { search: "dd1391" }).total, 1);
  assert.equal(sortMine(all, { status: "inactive" }).rows[0].shopify_product_id, "2");
  assert.equal(sortMine(all, { ours: "yes", held: new Set(["5950-CHE"]) }).rows[0].shopify_product_id, "2");
});
