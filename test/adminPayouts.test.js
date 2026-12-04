import test from "node:test";
import assert from "node:assert/strict";

import { loadPayouts, markUnitsPaid } from "../admin/adminPayouts.js";

function fakeBase(tables) {
  const writes = [];

  return {
    writes,
    airtable: {
      async select(table, { formula } = {}) {
        let records = tables[table] || [];
        if (table === "Inventory Units" && /To Pay/.test(formula || "")) records = records.filter((r) => r.fields["Payment Status"] === "To Pay");
        return { records, offset: "" };
      },
      async byIds(table, ids) {
        return new Map((tables[table] || []).filter((r) => ids.includes(r.id)).map((r) => [r.id, r.fields]));
      },
      async update(table, id, fields) {
        writes.push({ table, id, fields });
        return { id };
      }
    }
  };
}

const unit = (id, fields) => ({
  id,
  fields: { "Item ID": id.slice(-4), "Payment Status": "To Pay", Type: "Consignment", "Final Purchase Price": 100, "Seller ID": ["recSELLER00000001"], "Purchase Date": "2026-09-01", ...fields }
});

const sellers = [
  { id: "recSELLER00000001", fields: { "Seller ID": "SE-00001", "Full Name": "Jan Jansen", "Company Name": "Jansen Kicks", "Payout Info": "NL91 ABNA 0417 1643 00" } },
  { id: "recSELLER00000002", fields: { "Seller ID": "SE-00002", "Full Name": "Piet", "Payout Info": "" } }
];

test("payouts: To Pay units per seller with their Payout Info, the seller owed most on top", async () => {
  const { airtable } = fakeBase({
    "Sellers Database": sellers,
    "Unfulfilled Orders Log": [{ id: "recORDER000000007", fields: { "Order ID": "ORD-007001" } }],
    "Inventory Units": [
      unit("recUNIT0000000001", { "Unfulfilled Orders Log": ["recORDER000000007"], "Shipping Status": ["Delivered"], "Store Name": ["Genky"], "Shopify Order Number": ["7001"] }),
      unit("recUNIT0000000002", { "Member WTBs": ["recW"], "Member WTB ID": ["MWTB-9"], "Shipping Status (MWTB)": ["Shipped"], "Final Purchase Price": 50 }),
      unit("recUNIT0000000003", { "Seller ID": ["recSELLER00000002"], "Final Purchase Price": 400, Type: "Custom" }),
      unit("recUNIT0000000004", { "Payment Status": "Paid" })
    ]
  });

  const all = await loadPayouts(airtable, {});
  assert.equal(all.count, 3);
  assert.equal(all.total, 550);
  assert.deepEqual(all.groups.map((g) => [g.seller.name, g.total]), [["Piet", 400], ["Jansen Kicks", 150]]);
  assert.equal(all.groups[1].seller.payout_info, "NL91 ABNA 0417 1643 00");
  assert.equal(all.groups[1].rows[0].reference, "ORD-007001 · Genky · 7001");
  assert.equal(all.groups[1].rows[1].reference, "MWTB-9");

  assert.equal((await loadPayouts(airtable, { shipping: "delivered" })).count, 1);
  assert.equal((await loadPayouts(airtable, { shipping: "shipped_or_delivered" })).count, 2);
  assert.equal((await loadPayouts(airtable, { shipping: "not_shipped" })).count, 1);
  assert.equal((await loadPayouts(airtable, { type: "Custom" })).count, 1);
  assert.equal((await loadPayouts(airtable, { search: "se-00001" })).count, 2);
  assert.equal((await loadPayouts(airtable, { search: "ORD-007001" })).count, 1);
  assert.equal((await loadPayouts(airtable, { search: "mwtb-9" })).count, 1);
});

test("mark paid: only To Pay units of one seller, and only Payment Status is written", async () => {
  const base = fakeBase({
    "Inventory Units": [
      unit("recUNIT0000000001", {}),
      unit("recUNIT0000000002", { "Final Purchase Price": 77.5 }),
      unit("recUNIT0000000003", { "Seller ID": ["recSELLER00000002"] }),
      unit("recUNIT0000000004", { "Payment Status": "Paid" })
    ]
  });

  await assert.rejects(markUnitsPaid({ ids: [], airtable: base.airtable }), /at least one/);
  await assert.rejects(markUnitsPaid({ ids: ["recUNIT0000000004"], airtable: base.airtable }), /not on To Pay/);
  await assert.rejects(markUnitsPaid({ ids: ["recUNIT0000000001", "recUNIT0000000003"], airtable: base.airtable }), /one seller at a time/);
  assert.equal(base.writes.length, 0);

  const result = await markUnitsPaid({ ids: ["recUNIT0000000001", "recUNIT0000000002"], airtable: base.airtable });

  assert.equal(result.total, 177.5);
  assert.deepEqual(base.writes.map((w) => w.fields), [{ "Payment Status": "Paid" }, { "Payment Status": "Paid" }]);
});

test("payouts: Ticket Number is the reference, and a pair relinked to a newer order keeps its original order's shipping", async () => {
  const { airtable } = fakeBase({
    "Sellers Database": sellers,
    "Unfulfilled Orders Log": [
      { id: "recORDERNEW000001", fields: { "Order ID": "ORD-034826" } },
      { id: "recORDEROLD000001", fields: { "Order ID": "ORD-030157", "Store Name": ["Woovin"], "Shopify Order Number": "71107926", "Shipping Status": "Shipped", "Tracking URL": "https://dpd.example/1" } }
    ],
    "Inventory Units": [
      unit("recUNIT0000000001", { "Ticket Number": "ORD-030157", "Unfulfilled Orders Log": ["recORDERNEW000001"], "Store Name": ["Mentastore"], "Shopify Order Number": ["17374"] }),
      unit("recUNIT0000000002", { "Ticket Number": "IST-000110", "Unfulfilled Orders Log": ["recORDERNEW000001"], "Shipping Status": ["Delivered"], "Store Name": ["Genky"], "Shopify Order Number": ["7001"] })
    ]
  });

  const all = await loadPayouts(airtable, {});
  const [moved, intake] = all.groups[0].rows;
  assert.equal(moved.reference_id, "ORD-030157");
  assert.equal(moved.now_on, "ORD-034826");
  assert.equal(moved.shopify, "Woovin · 71107926");
  assert.equal(moved.shipping, "Shipped");
  assert.equal(moved.track, "https://dpd.example/1");
  // Not an order ticket: the linked order still supplies store and shipping.
  assert.equal(intake.reference_id, "IST-000110");
  assert.equal(intake.shopify, "Genky · 7001");
  assert.equal(intake.shipping, "Delivered");

  assert.equal((await loadPayouts(airtable, { search: "ORD-030157" })).count, 1);
  assert.equal((await loadPayouts(airtable, { search: "ORD-034826" })).count, 2);
  assert.equal((await loadPayouts(airtable, { shipping: "shipped_or_delivered" })).count, 2);
});

test("payouts: a pair sent to our warehouse first is due 2 + term working days after our scan, never later than the buyer's delivery", async () => {
  const orders = ["ORD-008001", "ORD-008002", "ORD-008003"].map((id, i) => ({ id: `recORDER00000008${i}`, fields: { "Order ID": id } }));
  const { airtable } = fakeBase({
    "Sellers Database": sellers,
    "Unfulfilled Orders Log": orders,
    "Inventory Units": orders.map((o, i) => unit(`recUNIT000000008${i}`, { "Unfulfilled Orders Log": [o.id] }))
  });
  const deliveriesFor = async () => new Map([
    ["ORD-008002", { delivered_at: "2026-12-04T10:00:00Z", source: "aftership" }],
    ["ORD-008003", { delivered_at: "2026-12-02T10:00:00Z", source: "aftership" }]
  ]);
  const arrivalsFor = async () => new Map([
    ["ORD-008001", { received_at: "2026-12-01T10:00:00Z" }],
    ["ORD-008002", { received_at: "2026-12-01T10:00:00Z" }]
  ]);

  const out = await loadPayouts(airtable, {}, { deliveriesFor, arrivalsFor, workingDays: 7 });
  const by = Object.fromEntries(out.groups[0].rows.map((r) => [r.reference_id, r]));
  // Scanned Tue 01-12, not delivered yet: 9 working days later.
  assert.equal(by["ORD-008001"].due, "2026-12-14");
  assert.equal(by["ORD-008001"].due_rule, "warehouse");
  assert.equal(by["ORD-008001"].received, "2026-12-01");
  // Buyer had it Fri 04-12 (due 15-12): the scan comes first.
  assert.equal(by["ORD-008002"].due, "2026-12-14");
  assert.equal(by["ORD-008002"].delivered, "2026-12-04");
  // No scan: the normal rule.
  assert.equal(by["ORD-008003"].due, "2026-12-11");
  assert.equal(by["ORD-008003"].due_rule, undefined);
});
