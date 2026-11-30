import test from "node:test";
import assert from "node:assert/strict";

import { addWorkingDays, amsterdamDay, createDeliveryLookup, dueDay, dutchHolidays, payoutWorkingDays } from "../admin/payoutDue.js";
import { loadPayouts } from "../admin/adminPayouts.js";

test("payout due: working days skip weekends and Dutch holidays, not counting the delivery day", () => {
  assert.equal(addWorkingDays("2026-11-27", 7), "2026-12-08"); // Friday -> Tuesday after next
  assert.equal(addWorkingDays("2026-11-30", 1), "2026-12-01");
  assert.equal(addWorkingDays("2026-11-28", 1), "2026-11-30"); // delivered on a Saturday
  assert.equal(addWorkingDays("2026-12-22", 3), "2026-12-28"); // over Christmas
  assert.equal(addWorkingDays("2026-11-27", 0), "2026-11-27");
  assert.ok(dutchHolidays(2026).has("2026-04-06")); // Easter Monday
  assert.ok(dutchHolidays(2026).has("2026-05-14")); // Ascension
  assert.ok(dutchHolidays(2025).has("2025-05-05")); // Liberation Day, lustrum year
  assert.ok(dutchHolidays(2025).has("2025-04-26")); // King's Day on a Sunday moves back
});

test("payout due: the delivery day is the Amsterdam day", () => {
  assert.equal(amsterdamDay("2026-11-03T23:30:00Z"), "2026-11-04");
  assert.equal(dueDay("2026-11-03T23:30:00Z", 7), "2026-11-13");
  assert.equal(dueDay("", 7), "");
});

test("payout due: number of working days comes from PAYOUT_WORKING_DAYS", () => {
  assert.equal(payoutWorkingDays({}), 7);
  assert.equal(payoutWorkingDays({ PAYOUT_WORKING_DAYS: "10" }), 10);
  assert.equal(payoutWorkingDays({ PAYOUT_WORKING_DAYS: "abc" }), 7);
});

test("payout due: delivery lookup reads orders/WTBs and External Sales deals", async () => {
  const asked = [];
  const db = {
    async get(path) {
      asked.push(path);
      if (path.startsWith("shipment_deliveries")) return [{ reference: "ORD-030001", delivered_at: "2026-11-02T10:00:00Z", source: "aftership" }];
      if (path.startsWith("external_sales")) return [{ deal_number: 187, delivered_at: "2026-11-27T08:59:00Z" }];
      return [];
    }
  };
  const found = await createDeliveryLookup({ db })(["ORD-030001", "MWTB-000400", "EXTD-000187", "", "ORD-030001"]);
  assert.equal(found.get("ORD-030001").source, "aftership");
  assert.equal(found.get("EXTD-000187").source, "external_sales");
  assert.equal(asked.length, 2);
  assert.match(decodeURIComponent(asked[0]), /in\.\("ORD-030001","MWTB-000400"\)/);
  assert.match(asked[1], /deal_number=in\.\(187\)/);
});

test("payouts: each unit carries its delivery and due day, earliest due first", async () => {
  const unit = (id, fields) => ({
    id,
    fields: { "Item ID": id.slice(-4), "Payment Status": "To Pay", "Final Purchase Price": 100, "Seller ID": ["recSELLER00000001"], "Purchase Date": "2026-10-01", ...fields }
  });
  const tables = {
    "Sellers Database": [{ id: "recSELLER00000001", fields: { "Seller ID": "SE-00001", "Full Name": "Jan" } }],
    "Unfulfilled Orders Log": [{ id: "recORDER000000001", fields: { "Order ID": "ORD-030001" } }],
    "Inventory Units": [
      unit("recUNIT0000000001", { "Ticket Number": "EXTD-000187" }),
      unit("recUNIT0000000002", { "Unfulfilled Orders Log": ["recORDER000000001"], "Ticket Number": "ORD-030001" }),
      unit("recUNIT0000000003", { "Member WTBs": ["recW"], "Member WTB ID": ["MWTB-000400"], "Purchase Date": "2026-09-01" })
    ]
  };
  const airtable = {
    async select(table) { return { records: tables[table] || [], offset: "" }; },
    async byIds(table, ids) { return new Map((tables[table] || []).filter((r) => ids.includes(r.id)).map((r) => [r.id, r.fields])); }
  };
  const deliveriesFor = async () => new Map([
    ["ORD-030001", { delivered_at: "2026-11-02T10:00:00Z", source: "aftership" }],
    ["EXTD-000187", { delivered_at: "2026-11-27T08:59:00Z", source: "external_sales" }]
  ]);

  const data = await loadPayouts(airtable, {}, { deliveriesFor, workingDays: 7 });
  const rows = data.groups[0].rows;
  assert.equal(data.working_days, 7);
  assert.deepEqual(rows.map((r) => [r.reference_id, r.delivered, r.due]), [
    ["ORD-030001", "2026-11-02", "2026-11-11"],
    ["EXTD-000187", "2026-11-27", "2026-12-08"],
    ["MWTB-000400", "", ""]
  ]);

  // Supabase down: the list still loads, without dates.
  const down = await loadPayouts(airtable, {}, { deliveriesFor: async () => { throw new Error("down"); } });
  assert.equal(down.count, 3);
  assert.equal(down.groups[0].rows[0].due, "");
});
