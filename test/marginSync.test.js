import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FIRM_RANGE_FIELDS, firmRangeFields, followsPricing } from "../marginSync.js";
import { maximumBuyingPrice, readMarginBands, stockBands, storeBandPrice, targetBuyingPrice } from "../vendor/storePricing.js";

// A real Firm Range from Merchants, aligned by hand with the bands below on 15-12-2026.
const fields = JSON.parse(readFileSync(new URL("./fixtures-firm-range.json", import.meta.url), "utf8"));
const BANDS = [[0, 50], [100, 45], [225, 50], [250, 55], [275, 65], [325, 75], [425, 85], [500, 95], [575, 100], [650, 110], [725, 120], [800, 130], [875, 140], [900, 150]]
  .map(([from, margin]) => ({ from, margin }));

test("all 38 bands have a Min and a Target field, read back by the pricing code", () => {
  assert.equal(new Set(FIRM_RANGE_FIELDS).size, 76);
  const all = Object.fromEntries(FIRM_RANGE_FIELDS.map((name) => [name, 1]));
  for (const kind of ["min", "target"]) {
    assert.deepEqual(readMarginBands(all, kind).map((b) => b.upTo), [75, ...Array.from({ length: 36 }, (_, i) => 100 + i * 25), Infinity]);
  }
});

test("the same table gives the limits that were set by hand", () => {
  const made = firmRangeFields(BANDS, fields);
  for (const name of FIRM_RANGE_FIELDS) assert.equal(made[name], fields[name], name);
});

test("a price built from the table is never above our limit, market or Lojiq Stock, at any price ending", () => {
  for (const ending of [0, 0.5, 0.95, 9]) {
    for (const [cut, extra] of [[0, 0], [10, 0], [10, 10], [40, 40], [0, 25]]) {
      const store = { ...fields, "Price Ending": ending };
      const bands = BANDS.map((b) => ({ from: b.from, margin: b.margin - cut, stock: b.margin - cut + extra }));
      const merchant = { ...store, ...firmRangeFields(bands, store) };
      for (const table of [bands, stockBands(bands)]) {
        for (let basis = 20; basis < 1600; basis += 1) {
          const sellingPrice = storeBandPrice({ basis, bands: table, merchantFields: merchant });
          const max = maximumBuyingPrice({ sellingPrice, vatType: "MARGIN", merchantFields: merchant });
          const target = targetBuyingPrice({ sellingPrice, vatType: "MARGIN", merchantFields: merchant });
          assert.ok(max >= basis, `${basis} sells at ${sellingPrice}, limit ${max}, ending ${ending}`);
          assert.ok(target <= max, `target ${target} above ${max} at ${basis}`);
        }
      }
    }
  }
});

test("the limit follows the margin on market prices, the target keeps its room", () => {
  const made = firmRangeFields(BANDS.map((b) => ({ ...b, margin: b.margin - 10, stock: b.margin })), fields);
  assert.equal(made["FR 200\u2013224 Min Margin"], 35);
  assert.equal(made["FR 200\u2013224 Target Margin"], 50);
});

test("saving the same table again changes nothing", () => {
  const bands = BANDS.map((b) => ({ ...b, margin: b.margin - 10, stock: b.margin }));
  const once = firmRangeFields(bands, fields);
  assert.deepEqual(firmRangeFields(bands, { ...fields, ...once }), once);
});

test("Base Costs come off, since Merchants adds them itself", () => {
  const made = firmRangeFields([{ from: 0, margin: 30 }], { ...fields, "Base Costs": 10 });
  assert.equal(made["FR <75 Min Margin"], 20);
  assert.equal(made["FR <75 Target Margin"], 35);
});

test("only Firm Range stores follow", () => {
  assert.equal(followsPricing(fields), true);
  assert.equal(followsPricing({ "Margin Method": "Percentage" }), false);
  assert.equal(followsPricing({}), false);
});
