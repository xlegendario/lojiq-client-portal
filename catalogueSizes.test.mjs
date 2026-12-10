import test from "node:test";
import assert from "node:assert/strict";
import { allSizes, pageBands } from "./catalogueSizes.js";

const now = new Date("2026-12-10T12:00:00Z");
const fresh = "2026-12-10T08:00:00Z";
const fields = { "Firm Range Min Margins": "55,65,70,85" };

test("held sizes stay as they are, the rest are sourced on order, in size order", () => {
  const rows = allSizes({
    held: [{ size: "42", pairs: 2, delivery: "48h", lojiq_price: 120, selling_price: 175 }],
    marketSizes: ["40", "42", "42 2/3", "45"],
    prices: [
      { size: "40", source: "goat", cost: 100, observed_at: fresh },
      { size: "42 2/3", source: "goat", cost: 110, observed_at: fresh }
    ],
    merchantFields: fields,
    bands: [{ from: 0, margin: 40 }],
    now
  });

  assert.deepEqual(rows.map((r) => r.size), ["40", "42", "42 2/3", "45"]);
  assert.equal(rows[1].sourced, false);
  assert.equal(rows[1].selling_price, 175);
  assert.equal(rows[0].sourced, true);
  assert.ok(rows[0].selling_price >= 140);
  assert.equal(rows[0].lojiq_price, 100);
  assert.equal(rows[3].selling_price, null, "no market price: not priced yet");
});

test("a stale market price does not price a size", () => {
  const [row] = allSizes({
    marketSizes: ["41"],
    prices: [{ size: "41", source: "goat", cost: 100, observed_at: "2026-12-01T00:00:00Z" }],
    merchantFields: fields,
    now
  });
  assert.equal(row.selling_price, null);
});

test("page bands: saved Lojiq Stock margins first, autopricing bands only with the subscription", () => {
  assert.equal(pageBands({}, [{ from: 0, margin: 30 }]), null);
  assert.deepEqual(pageBands({ "Autopricing?": true }, [{ from: 0, margin: 30 }]), [{ from: 0, margin: 30 }]);
});
