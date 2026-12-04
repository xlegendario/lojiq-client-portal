import test from "node:test";
import assert from "node:assert/strict";
import { buildPaymentsLog, paidHow } from "../admin/paymentsLog.js";

const row = (id, seller, amount, extra = {}) => ({
  id, item: `OUT-${id.slice(-3)}`, reference_id: `ORD-${id.slice(-3)}`, reference: "", product: "Dunk", size: "42", amount,
  status: "Paid", payment_note: "", seller_record_id: `rec${seller.padEnd(14, "x")}`, seller: { name: seller, discord: seller.toLowerCase() }, ...extra
});

test("paid units per day (Amsterdam), per seller, with how and the ticks", () => {
  const rows = new Map([
    ["recUNIT000000001", row("recUNIT000000001", "Anna", 100)],
    ["recUNIT000000002", row("recUNIT000000002", "Anna", 50, { payment_note: "PayPal" })],
    ["recUNIT000000003", row("recUNIT000000003", "Bram", 75)],
    ["recUNIT000000004", row("recUNIT000000004", "Bram", 20, { status: "To Pay" })]
  ]);
  const entries = [
    { created_at: "2026-12-03T23:30:00Z", actor_name: "Dario", action: "Payout exported and marked paid", record_id: "recUNIT000000001" },
    { created_at: "2026-12-04T08:00:00Z", actor_name: "Dario", action: "Payout marked paid", record_id: "recUNIT000000002" },
    { created_at: "2026-12-03T10:00:00Z", actor_name: "Dario", action: "Payout sent to Mollie and marked paid", record_id: "recUNIT000000003" },
    // Paid, then back on To Pay: not in the log.
    { created_at: "2026-12-03T10:00:00Z", actor_name: "Dario", action: "Payout marked paid", record_id: "recUNIT000000004" },
    // A unit Airtable no longer has.
    { created_at: "2026-12-03T10:00:00Z", actor_name: "Dario", action: "Payout marked paid", record_id: "recGONE000000000" }
  ];
  const ticks = new Map([["recUNIT000000003", { ticket_closed_at: "2026-12-04T09:00:00Z", review_asked_at: "2026-12-04T09:00:00Z" }]]);
  const days = buildPaymentsLog({ entries, rows, ticks });

  // 23:30 UTC on the 3rd is the 4th in Amsterdam.
  assert.deepEqual(days.map((d) => [d.day, d.count, d.total, d.open]), [["2026-12-04", 2, 150, 2], ["2026-12-03", 1, 75, 0]]);
  assert.deepEqual(days[0].sellers.map((s) => [s.seller.name, s.total, s.units.map((u) => u.how)]), [["Anna", 150, ["ING file", "PayPal"]]]);
  assert.equal(days[1].sellers[0].units[0].how, "Mollie");
  assert.equal(days[1].sellers[0].units[0].ticket_closed, true);
  assert.equal(paidHow("Payout marked paid", "15490 (MON20260211)"), "Mark paid");
});
