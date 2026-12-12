import test from "node:test";
import assert from "node:assert/strict";

import { CANCEL_OUTCOMES, cancelPlan, conditionNote, conditionWith, createExternalSalesCancel, discountPlan, repricePlan } from "../admin/externalSalesCancel.js";
import { fakeDb } from "./fakeSupabase.js";

// Rows in Supabase, so ids that look like it.
const S1 = "11111111-1111-4111-8111-111111111111";
const P1 = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const P2 = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

const SALE = {
  id: S1,
  deal_number: 81,
  buyer_company: "Conquer Shop S.R.L.",
  buyer_name: "Delia Stepan",
  total_selling_price: 600,
  paid_amount: 0,
  refunded_amount: 0,
  payment_status: "pending",
  shipping_status: "shipped",
  bookkeeping_status: "invoiced",
  notes: ""
};

const PAIRS = [
  { id: P1, sale_id: S1, item_id: "PCS-007999", sku: "A01FW702-BLK", size: "42", inventory_unit_record_id: "recA", selling_price: 250, purchase_price_ex_vat: 200, selling_vat_type: "Margin", created_at: "2026-09-20T10:00:00Z" },
  { id: P2, sale_id: S1, inventory_unit_record_id: "recB", selling_price: 350, purchase_price_ex_vat: 300, selling_vat_type: "Margin", created_at: "2026-09-20T10:01:00Z" }
];

const INVOICES = [{ id: "i1", kind: "sale", invoice_number: "KC202609-2100", rompslomp_invoice_id: "900", vat_route: "Margin", journal_entry_id: "j1" }];

test("the unit says where the pair went, off which deal and when", () => {
  const when = new Date("2026-09-24T10:00:00Z");

  assert.equal(conditionNote(SALE, "return", when), "Return from Conquer Shop S.R.L. (EXTD-000081, 24-09-2026)");
  assert.equal(conditionNote(SALE, "store_consign", when), "At Conquer Shop S.R.L. (EXTD-000081, 24-09-2026)");
  assert.equal(conditionNote(SALE, "lost", when), "Lost on the way to Conquer Shop S.R.L. (EXTD-000081, 24-09-2026)");
  assert.equal(conditionNote(SALE, "written_off", when), "Written off, kept by Conquer Shop S.R.L. (EXTD-000081, 24-09-2026)");
  assert.equal(conditionNote(SALE, "nonsense", when), "");
});

test("only a pair that comes back to us is sellable again and puts its stock back", () => {
  assert.deepEqual(
    Object.entries(CANCEL_OUTCOMES).map(([key, rule]) => [key, rule.available, rule.stockBack, rule.toPartner]),
    [
      ["return", true, true, true],
      ["store_consign", true, true, false],
      ["lost", false, false, false],
      ["written_off", false, false, false],
      // The fifth undoes the buying instead of keeping the pair: only for a
      // consignor, and only while he was not paid.
      ["to_consignor", false, true, false],
      // The rest of the returns flow's choices (03-11-2026): only a lost pair
      // keeps its stock out.
      ["seller_gone", false, true, false],
      ["flawed", false, true, false],
      ["in_warehouse", true, true, false],
      ["send_back", false, true, false],
      ["troubled", false, true, false],
      ["partner_shelf", false, true, true],
      ["lost_here", false, false, false]
    ]
  );
});

test("the note goes in front of what the unit already said, and never twice", () => {
  assert.equal(conditionWith("At Jan", "Small scuff on the toe"), "At Jan - Small scuff on the toe");
  assert.equal(conditionWith("At Jan", ""), "At Jan");
  assert.equal(conditionWith("", "Small scuff"), "Small scuff");
  assert.equal(conditionWith("At Jan", "At Jan - Small scuff"), "At Jan - Small scuff");
});

test("the plan says what is left, what is credited and what has to go back", () => {
  const plan = cancelPlan({ sale: SALE, pairs: PAIRS, pairIds: [P1], invoices: INVOICES });

  assert.equal(plan.ok, true);
  assert.equal(plan.cancelled_value, 250);
  assert.equal(plan.new_total, 350);
  assert.deepEqual(plan.credits, ["KC202609-2100"]);
  assert.equal(plan.reinvoice, true);
  assert.equal(plan.ends_deal, false);
  assert.equal(plan.refund, 0);

  // Paid in full: the difference has to go back.
  const paid = cancelPlan({ sale: { ...SALE, payment_status: "paid" }, pairs: PAIRS, pairIds: [P1], invoices: INVOICES });
  assert.equal(paid.refund, 250);

  // Everything off the deal ends it, and there is nothing left to invoice.
  const all = cancelPlan({ sale: SALE, pairs: PAIRS, pairIds: [P1, P2], invoices: INVOICES });
  assert.equal(all.ends_deal, true);
  assert.equal(all.new_total, 0);
  assert.equal(all.reinvoice, false);
});

test("a deal without a price per pair cannot lose one pair", () => {
  const unpriced = PAIRS.map((pair) => ({ ...pair, selling_price: null }));
  const plan = cancelPlan({ sale: SALE, pairs: unpriced, pairIds: [P1], invoices: [] });

  assert.equal(plan.ok, false);
  assert.match(plan.problems.join(" "), /price per pair/);

  assert.equal(cancelPlan({ sale: SALE, pairs: PAIRS, pairIds: [], invoices: [] }).ok, false);
});

function fakes({ sale = SALE, pairs = PAIRS, invoices = INVOICES, partnerStock = [], unitFields = {}, invoicingIs = {} } = {}) {
  const db = fakeDb({
    external_sales: [{ ...sale }],
    external_sale_pairs: pairs.map((pair) => ({ ...pair })),
    external_sale_invoices: invoices.map((invoice) => ({ ...invoice })),
    external_sale_invoice_deals: invoices.map((invoice) => ({ invoice_id: invoice.id, sale_id: sale.id })),
    partner_stock: partnerStock.map((row) => ({ ...row }))
  });

  const units = new Map([
    ["recA", { "Item Condition": "Box damaged", ...(unitFields.recA || {}) }],
    ["recB", { ...(unitFields.recB || {}) }]
  ]);
  const written = [];

  const airtable = {
    byIds: async (_table, ids) => new Map(ids.map((id) => [id, units.get(id) || {}])),
    update: async (_table, id, fields) => { written.push({ id, fields }); return { id, fields }; }
  };

  const calls = [];
  const invoicing = {
    credit: async (saleId, invoiceId) => { calls.push(["credit", invoiceId]); return { credit: "KC202609-2101", of: "KC202609-2100" }; },
    invoice: async (saleId) => { calls.push(["invoice", saleId]); return { invoices: [{ invoice_number: "KC202609-2102" }] }; },
    amend: async (saleId, invoiceId) => { calls.push(["amend", invoiceId]); return { invoice: "KC202609-2100", was: 600, became: 650 }; },
    mailInvoices: async (saleId, options) => { calls.push(["mail", options?.corrected ? "corrected" : "plain"]); return { to: "buyer@example.com" }; }
  };

  return { db, written, calls, cancel: createExternalSalesCancel({ db, airtable, invoicing: { ...invoicing, ...invoicingIs } }) };
}

test("cancelling one pair credits, re-invoices, frees the unit and asks for the refund", async () => {
  const { db, written, calls, cancel } = fakes({ sale: { ...SALE, payment_status: "paid", paid_amount: 600 } });

  const out = await cancel.cancelPairs(S1, { pair_ids: [P1], reason: "Wrong size sent", outcome: "return", by: "Dario" });

  assert.equal(out.cancelled, 1);
  assert.equal(out.refund, 250);
  assert.deepEqual(calls, [["credit", "i1"], ["invoice", S1]]);

  const pair = db.tables.external_sale_pairs.find((p) => p.id === P1);
  assert.ok(pair.cancelled_at);
  assert.equal(pair.cancel_outcome, "return");
  assert.equal(pair.cancel_reason, "Wrong size sent");

  const deal = db.tables.external_sales[0];
  assert.equal(deal.total_selling_price, 350);
  assert.equal(deal.bookkeeping_status, "to_invoice");
  // Paid more than the deal is now worth: open again until the money is back.
  assert.equal(deal.payment_status, "partially_paid");

  // What happened is one note on the deal, in the words of the outcome.
  const note = db.tables.external_sale_notes[0];
  assert.equal(note.written_by, "Dario");
  assert.match(note.body, /Cancelled 1 pair: PCS-007999 \(Return\) - Wrong size sent/);

  // The unit goes back to stock, marked, with the story in front of what it said.
  assert.equal(written.length, 1);
  assert.equal(written[0].id, "recA");
  assert.equal(written[0].fields["Availability Status"], "Available");
  assert.equal(written[0].fields["Cancel Status"], "Return");
  assert.match(written[0].fields["Item Condition"], /^Return from Conquer Shop S\.R\.L\. \(EXTD-000081, \d\d-\d\d-\d{4}\) - Box damaged$/);
});

test("the last pair off the deal ends it", async () => {
  const { db, written, calls, cancel } = fakes();

  const out = await cancel.cancelPairs(S1, { pair_ids: [P1, P2], outcome: "return" });

  assert.equal(out.cancelled, 2);
  // Nothing is left to invoice, so only the credit runs.
  assert.deepEqual(calls, [["credit", "i1"]]);
  assert.equal(written.every((w) => w.fields["Availability Status"] === "Available"), true);

  const deal = db.tables.external_sales[0];
  assert.equal(deal.shipping_status, "cancelled");
  assert.equal(deal.payment_status, "cancelled");
  assert.equal(deal.bookkeeping_status, "credited");
  assert.equal(deal.total_selling_price, 0);
  assert.ok(deal.cancelled_at);
});

test("a refund is written down, never more than came in", async () => {
  const { db, cancel } = fakes({ sale: { ...SALE, payment_status: "partially_paid", paid_amount: 600, total_selling_price: 350 } });

  const saved = await cancel.registerRefund(S1, { amount: 250, date: "2026-09-23", note: "IBAN NL12", by: "Dario" });

  assert.equal(saved.refunded_amount, 250);
  assert.equal(saved.paid_amount, 350);
  assert.equal(saved.payment_status, "paid");
  assert.match(saved.payment_note, /refunded 250.00 by bank by Dario: IBAN NL12/);

  await assert.rejects(() => cancel.registerRefund(S1, { amount: 500 }), /more than came in/);
  await assert.rejects(() => cancel.registerRefund(S1, { amount: 0 }), /amount that went back/);
});

test("the amount is read the way it is typed", async () => {
  /*
    Dario gave 20 off a flawed pair, transferred the 20 back and could not
    write it down: "Enter the amount that went back" about the 20,00 that
    was standing in the box. The dialog fills in that comma itself.
  */
  const { cancel } = fakes({ sale: { ...SALE, payment_status: "paid", paid_amount: 230, total_selling_price: 210 } });

  const saved = await cancel.registerRefund(S1, { amount: "20,00", date: "2026-10-12", note: "Bank" });

  assert.equal(saved.refunded_amount, 20);
  assert.equal(saved.paid_amount, 210);
  assert.equal(saved.payment_status, "paid", "210 came in on a 210 deal: nothing is open");
});

/* ---------------- a partner's pair ---------------- */

const SHELF = { id: "cccccccc-3333-4333-8333-cccccccccccc", sku: "A01FW702-BLK", size: "42", status: "sold", sold_ref: "EXTD-000081", inventory_unit_id: "PCS-006200" };
const partnerPairs = () => [{ ...PAIRS[0], partner_stock_id: SHELF.id }, PAIRS[1]];

test("an unpaid partner pair that comes back goes on the partner's shelf again", async () => {
  const { db, written, cancel } = fakes({ pairs: partnerPairs(), partnerStock: [SHELF], unitFields: { recA: { "Payment Status": "To Pay" } } });

  await cancel.cancelPairs(S1, { pair_ids: [P1], outcome: "return" });

  const shelf = db.tables.partner_stock[0];
  assert.equal(shelf.status, "in_stock");
  assert.equal(shelf.sold_ref, null);

  // The unit made for the sale is switched off: we do not owe for it.
  assert.equal(written[0].id, "recA");
  assert.equal(written[0].fields["Availability Status"], "Inactive");
});

test("a partner pair we already paid for stays ours", async () => {
  const { db, written, cancel } = fakes({ pairs: partnerPairs(), partnerStock: [SHELF], unitFields: { recA: { "Payment Status": "Paid", "Item Condition": "Box damaged" } } });

  await cancel.cancelPairs(S1, { pair_ids: [P1], outcome: "return" });

  // Paid is bought: the shelf keeps it as sold and the unit joins our stock.
  assert.equal(db.tables.partner_stock[0].status, "sold");
  assert.equal(written.length, 1);
  assert.equal(written[0].id, "recA");
  assert.equal(written[0].fields["Availability Status"], "Available");
  assert.equal(written[0].fields["Cancel Status"], "Return");
  assert.match(written[0].fields["Item Condition"], /^Return from Conquer Shop S\.R\.L\. \(EXTD-000081, \d\d-\d\d-\d{4}\) - Box damaged$/);
});

/* ---------------- a discount, with the shoes gone ---------------- */

test("a discount says what each pair becomes and what the deal is worth", () => {
  const plan = discountPlan({ sale: SALE, pairs: PAIRS, wanted: [{ id: P1, amount: 50, reason: "Small mark" }], invoices: INVOICES });

  assert.equal(plan.ok, true);
  assert.equal(plan.given, 50);
  assert.deepEqual(plan.lines[0], {
    id: P1, pair: "PCS-007999", amount: 50, reason: "Small mark", was: 250, becomes: 200, discount_so_far: 50,
    // No seller share asked for: his payout stays where it was.
    seller_amount: 0, purchase_was: 200, purchase_becomes: null, unit: "recA", partner: false, purchase_expense_id: ""
  });
  assert.equal(plan.new_total, 550, "the other pair keeps its price");
  assert.equal(plan.reinvoice, true);
});

test("a discount is never the whole price, and never on a pair that is gone", () => {
  const whole = discountPlan({ sale: SALE, pairs: PAIRS, wanted: [{ id: P1, amount: 250 }] });
  assert.match(whole.problems[0], /whole price of 250.00: cancel the pair instead/);

  const none = discountPlan({ sale: SALE, pairs: PAIRS, wanted: [{ id: P1, amount: 0 }] });
  assert.match(none.problems[0], /Enter what comes off PCS-007999/);

  const cancelled = discountPlan({ sale: SALE, pairs: [{ ...PAIRS[0], cancelled_at: "2026-09-24" }], wanted: [{ id: P1, amount: 50 }] });
  assert.match(cancelled.problems[0], /no longer on this deal/);
});

test("discounting credits, writes the pair cheaper and invoices again", async () => {
  const { db, written, calls, cancel } = fakes();

  const out = await cancel.discountPairs(S1, { pairs: [{ id: P1, amount: 50 }], reason: "Small mark", by: "Dario" });

  assert.equal(out.given, 50);
  assert.equal(out.new_total, 550);
  assert.deepEqual(calls, [["credit", "i1"], ["invoice", S1]]);

  const pair = db.tables.external_sale_pairs.find((p) => p.id === P1);
  assert.equal(pair.selling_price, 200);
  assert.equal(pair.discount, 50);
  assert.equal(pair.discount_reason, "Small mark");
  assert.ok(pair.discounted_at);
  assert.equal(pair.cancelled_at, undefined, "the pair stays sold");

  // Nothing moves in stock: the buyer keeps the shoes.
  assert.deepEqual(written, []);

  const deal = db.tables.external_sales[0];
  assert.equal(deal.total_selling_price, 550);
  assert.equal(deal.bookkeeping_status, "to_invoice");
  assert.match(db.tables.external_sale_notes[0].body, /Discount 50.00: PCS-007999 250.00 -> 200.00 - Small mark/);
});

test("the seller can give up part of a discount: his payout drops on the pair and the unit (EXTD-000098)", async () => {
  const { db, written, cancel } = fakes();

  const out = await cancel.discountPairs(S1, { pairs: [{ id: P1, amount: 20, seller_amount: 20 }], reason: "Flaw on the laces" });

  const pair = db.tables.external_sale_pairs.find((p) => p.id === P1);
  assert.equal(pair.selling_price, 230);
  assert.equal(pair.purchase_price_ex_vat, 180, "what Earnings counts as the cost");

  const unit = written.find((w) => w.id === "recA");
  assert.equal(unit.fields["Purchase Price"], 180);
  assert.equal(unit.fields["Selling Price"], 230);
  assert.match(unit.fields["Payment Note"], /180\.00/);
  assert.match(out.log.join(" "), /seller payout 200.00 -> 180.00/);
  assert.match(db.tables.external_sale_notes[0].body, /\(seller 200.00 -> 180.00\)/);
});

test("a seller already paid out keeps his unit, and the log says to get it back", async () => {
  const { db, written, cancel } = fakes({ unitFields: { recA: { "Payment Status": "Paid" } } });

  const out = await cancel.discountPairs(S1, { pairs: [{ id: P1, amount: 20, seller_amount: 20 }] });

  assert.equal(db.tables.external_sale_pairs.find((p) => p.id === P1).purchase_price_ex_vat, 180);
  assert.equal(written.filter((w) => w.id === "recA").length, 0);
  assert.match(out.log.join(" "), /already paid 200.00; get 20.00 back/);
});

test("without a seller share the payout is left alone, and more than his payout is refused", () => {
  const plain = discountPlan({ sale: SALE, pairs: PAIRS, wanted: [{ id: P1, amount: 20 }] });
  assert.equal(plain.lines[0].purchase_becomes, null);

  const tooMuch = discountPlan({ sale: SALE, pairs: PAIRS, wanted: [{ id: P1, amount: 20, seller_amount: 200 }] });
  assert.equal(tooMuch.ok, false);
  assert.match(tooMuch.problems.join(" "), /more than his payout of 200.00/);
});

test("a second discount is added to the first, and a paid deal owes the difference", async () => {
  const { db, cancel } = fakes({ sale: { ...SALE, payment_status: "paid", paid_amount: 600 }, pairs: [{ ...PAIRS[0], discount: 50, selling_price: 200 }, PAIRS[1]] });

  const out = await cancel.discountPairs(S1, { pairs: [{ id: P1, amount: 25 }] });

  assert.equal(out.new_total, 525);
  assert.equal(out.refund, 75, "600 came in, 525 is owed");
  assert.match(out.log.join(" "), /Refund the buyer 75.00 by bank/);

  assert.equal(db.tables.external_sale_pairs.find((p) => p.id === P1).discount, 75);

  /*
    The deal stays paid. The buyer handed over everything and more; saying
    "partially paid" claims money is still owed to us, which is the opposite
    of the truth and sent Dario to Mark as paid with a negative amount. What
    came in is written down, because the total has just dropped below it and
    would otherwise be the only record of it, and the 75 shows up under
    "Refund still to be paid back" until Mark refunded settles it.
  */
  assert.equal(db.tables.external_sales[0].payment_status, "paid");
  assert.equal(db.tables.external_sales[0].paid_amount, 600);
});

test("a discount on a deal paid in full and never written down still knows what came in", async () => {
  // Paid in one go, so nothing was ever put in paid_amount: being paid said
  // it. The deal's own total stands in for it until a discount lowers that.
  const { db, cancel } = fakes({ sale: { ...SALE, payment_status: "paid", paid_amount: null } });

  const out = await cancel.discountPairs(S1, { pairs: [{ id: P1, amount: 40 }] });

  assert.equal(out.refund, 40);
  assert.equal(db.tables.external_sales[0].paid_amount, Number(SALE.total_selling_price));
  assert.equal(db.tables.external_sales[0].payment_status, "paid");
});

test("on a one-pair deal the deal's own price is the pair's price", () => {
  const lone = [{ ...PAIRS[0], selling_price: null }];
  const plan = discountPlan({ sale: { ...SALE, total_selling_price: 250 }, pairs: lone, wanted: [{ id: P1, amount: 50 }] });

  assert.equal(plan.ok, true);
  assert.equal(plan.lines[0].was, 250);
  assert.equal(plan.new_total, 200);

  // With more pairs on it there is nothing to divide the total over.
  const two = discountPlan({ sale: SALE, pairs: [lone[0], { ...PAIRS[1], selling_price: null }], wanted: [{ id: P1, amount: 50 }] });
  assert.match(two.problems[0], /Enter the selling price of PCS-007999 first/);
});

test("a lone pair without its own price is still worth what the deal was", () => {
  const plan = cancelPlan({ sale: { ...SALE, total_selling_price: 165 }, pairs: [{ ...PAIRS[0], selling_price: null }], pairIds: [P1], invoices: INVOICES });

  assert.equal(plan.ok, true);
  assert.equal(plan.cancelled_value, 165, "not 0,00");
  assert.equal(plan.new_total, 0);
  assert.equal(plan.ends_deal, true);
});

/* ------------------------------------------------------------------ *
 * Changing what a deal is worth, after it was invoiced
 * ------------------------------------------------------------------ */

test("a price that goes up credits the old invoice and makes a new one", () => {
  const plan = repricePlan({ sale: SALE, pairs: PAIRS, wanted: [{ id: P1, price: 300 }], invoices: INVOICES });

  assert.equal(plan.ok, true, plan.problems.join(" "));
  assert.deepEqual(plan.lines.map((l) => [l.was, l.becomes, l.difference]), [[250, 300, 50]]);
  assert.equal(plan.was_total, 600);
  assert.equal(plan.new_total, 650);
  assert.equal(plan.difference, 50);
  assert.equal(plan.reinvoice, true);
  assert.ok(plan.credits.length, "the open invoice is credited");
});

test("a price that goes down is the same road", () => {
  const plan = repricePlan({ sale: SALE, pairs: PAIRS, wanted: [{ id: P1, price: 200 }], invoices: INVOICES });

  assert.equal(plan.new_total, 550);
  assert.equal(plan.difference, -50);
});

test("what still has to come in, and what has to go back", () => {
  const paid = { ...SALE, payment_status: "paid" };

  const up = repricePlan({ sale: paid, pairs: PAIRS, wanted: [{ id: P1, price: 300 }], invoices: INVOICES });
  assert.equal(up.to_collect, 50);
  assert.equal(up.refund, 0);

  const down = repricePlan({ sale: paid, pairs: PAIRS, wanted: [{ id: P1, price: 200 }], invoices: INVOICES });
  assert.equal(down.refund, 50);
  assert.equal(down.to_collect, 0);
});

test("a price that is not a change, and a price that is not a price", () => {
  const same = repricePlan({ sale: SALE, pairs: PAIRS, wanted: [{ id: P1, price: 250 }], invoices: INVOICES });
  assert.equal(same.ok, false);
  assert.match(same.problems.join(" "), /already has/);

  const nothing = repricePlan({ sale: SALE, pairs: PAIRS, wanted: [{ id: P1, price: 0 }], invoices: INVOICES });
  assert.equal(nothing.ok, false);
  assert.match(nothing.problems.join(" "), /worth now/);

  const cancelled = repricePlan({ sale: { ...SALE, payment_status: "cancelled" }, pairs: PAIRS, wanted: [{ id: P1, price: 300 }] });
  assert.equal(cancelled.ok, false);
});

test("changing the invoice credits first, then writes the prices, then invoices again", async () => {
  const { db, calls, cancel } = fakes({ sale: { ...SALE, payment_status: "paid", paid_amount: 600 } });

  const out = await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 300 }], reason: "Buyer pays the shipping" });

  assert.deepEqual(calls, [["credit", "i1"], ["invoice", S1]], "the old invoice comes off before the new one is made");

  const pair = db.tables.external_sale_pairs.find((p) => p.id === P1);
  assert.equal(Number(pair.selling_price), 300);

  const sale = db.tables.external_sales[0];
  assert.equal(Number(sale.total_selling_price), 650);
  assert.equal(sale.bookkeeping_status, "to_invoice");

  // Paid 600 on a deal that is now 650: not simply paid any more, and the
  // amount held is what it always was.
  assert.equal(sale.payment_status, "partially_paid");
  assert.equal(Number(sale.paid_amount), 600);

  assert.equal(out.to_collect, 50);
  assert.equal(out.refund, 0);
  assert.ok(out.log.some((line) => /still has to come in/.test(line)));
});

test("a price nobody changed is refused before anything is written", async () => {
  const { calls, cancel } = fakes();

  await assert.rejects(
    () => cancel.repricePairs(S1, { pairs: [{ id: P1, price: 250 }] }),
    /already has/
  );

  assert.deepEqual(calls, [], "nothing was credited");
});

/* ------------------------------------------------------------------ *
 * Changing the invoice itself, instead of crediting it
 *
 * Rompslomp's API cannot tie a credit note to the invoice it credits, so a
 * credit leaves two open documents behind. An invoice nobody has paid yet is
 * corrected and sent again under its own number.
 * ------------------------------------------------------------------ */

// A deal that can really be invoiced: a buyer, and a VAT type on both sides
// of every pair. Without those the plan is not ok and nothing can be changed.
const BILLABLE = { ...SALE, buyer_uuid: "b1", buyer_email: "buyer@example.com" };
const BILLABLE_PAIRS = PAIRS.map((pair) => ({ ...pair, purchase_vat_type: "Margin" }));

test("an invoice nobody paid is changed, not credited", () => {
  const plan = repricePlan({ sale: BILLABLE, pairs: BILLABLE_PAIRS, wanted: [{ id: P1, price: 300 }], invoices: INVOICES });

  assert.equal(plan.ok, true, plan.problems.join(" "));
  assert.deepEqual(plan.amend, ["KC202609-2100"]);
  assert.deepEqual(plan.credits, [], "nothing is credited");
  assert.equal(plan.reinvoice, false, "and no second invoice is written");
});

test("money that already came in means crediting, whatever the invoice says", () => {
  for (const paid of [{ payment_status: "paid", paid_amount: 600 }, { payment_status: "partially_paid", paid_amount: 300 }, { paid_amount: 50 }]) {
    const plan = repricePlan({ sale: { ...BILLABLE, ...paid }, pairs: BILLABLE_PAIRS, wanted: [{ id: P1, price: 300 }], invoices: INVOICES });

    assert.deepEqual(plan.amend, [], JSON.stringify(paid));
    assert.ok(plan.credits.length, JSON.stringify(paid));
    assert.equal(plan.reinvoice, true, JSON.stringify(paid));
  }
});

test("a deal that needs an invoice it does not have is credited and written again", () => {
  const pairs = [BILLABLE_PAIRS[0], { ...BILLABLE_PAIRS[1], purchase_vat_type: "VAT21", selling_vat_type: "VAT0" }];
  const plan = repricePlan({ sale: BILLABLE, pairs, wanted: [{ id: P1, price: 300 }], invoices: INVOICES });

  assert.deepEqual(plan.amend, [], "one Margin invoice cannot carry a VAT route too");
  assert.equal(plan.reinvoice, true);
});

test("changing an unpaid invoice writes the prices, changes the invoice and sends the corrected one", async () => {
  const { db, calls, cancel } = fakes({ sale: BILLABLE, pairs: BILLABLE_PAIRS });

  const out = await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 300 }], reason: "Buyer pays the shipping" });

  assert.deepEqual(calls, [["amend", "i1"], ["mail", "corrected"]], "nothing credited, no new invoice");

  const pair = db.tables.external_sale_pairs.find((p) => p.id === P1);
  assert.equal(Number(pair.selling_price), 300, "the new price is on the pair before the invoice is changed");

  const sale = db.tables.external_sales[0];
  assert.equal(Number(sale.total_selling_price), 650);
  assert.equal(sale.bookkeeping_status, "invoiced", "it keeps the invoice it has");

  assert.ok(out.log.some((line) => /KC202609-2100 changed 600\.00 -> 650\.00/.test(line)), out.log.join(" | "));
  assert.ok(out.log.some((line) => /sent to buyer@example\.com/.test(line)), out.log.join(" | "));
});

test("an invoice that will not change is not sent to the buyer either", async () => {
  const { calls, cancel } = fakes({
    sale: BILLABLE,
    pairs: BILLABLE_PAIRS,
    invoicingIs: { amend: async () => { throw new Error("KC202609-2100 is overpaid in Rompslomp"); } }
  });

  const out = await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 300 }] });

  assert.deepEqual(calls, [], "no mail went out");
  assert.ok(out.log.some((line) => /was not changed: KC202609-2100 is overpaid/.test(line)), out.log.join(" | "));
  assert.ok(out.log.some((line) => /Nothing was sent to the buyer/.test(line)), out.log.join(" | "));
});

test("crediting a paid invoice says which two documents to settle in Rompslomp", async () => {
  const { cancel } = fakes({ sale: { ...BILLABLE, payment_status: "paid", paid_amount: 600 }, pairs: BILLABLE_PAIRS });

  const out = await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 300 }] });

  assert.ok(out.log.some((line) => /settle KC202609-2101 against KC202609-2102/.test(line)), out.log.join(" | "));
  assert.ok(out.log.some((line) => /50\.00 still has to come in/.test(line)), out.log.join(" | "));
});

test("a changed invoice has nothing to settle", async () => {
  const { cancel } = fakes({ sale: BILLABLE, pairs: BILLABLE_PAIRS });

  const out = await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 300 }] });

  assert.ok(!out.log.some((line) => /settle/.test(line)), out.log.join(" | "));
});

test("a cancel that leaves pairs behind says the same thing", async () => {
  const { cancel } = fakes({ sale: { ...BILLABLE, payment_status: "paid", paid_amount: 600 }, pairs: BILLABLE_PAIRS });

  const out = await cancel.cancelPairs(S1, { pair_ids: [P1], reason: "Wrong size sent", outcome: "return", by: "Dario" });

  assert.ok(out.log.some((line) => /settle KC202609-2101 against KC202609-2102/.test(line)), out.log.join(" | "));
});

test("what is left to settle is in the deal's notes, not only in the log", async () => {
  const { db, cancel } = fakes({ sale: { ...BILLABLE, payment_status: "paid", paid_amount: 600 }, pairs: BILLABLE_PAIRS });

  await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 300 }], by: "Dario" });

  const notes = db.tables.external_sale_notes || [];
  const settle = notes.find((n) => /settle KC202609-2101 against KC202609-2102/.test(n.body));

  assert.ok(settle, notes.map((n) => n.body).join(" | "));
  assert.equal(settle.written_by, "Dario");
});

test("a changed invoice leaves nothing to settle in the notes either", async () => {
  const { db, cancel } = fakes({ sale: BILLABLE, pairs: BILLABLE_PAIRS });

  await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 300 }], by: "Dario" });

  assert.ok(!(db.tables.external_sale_notes || []).some((n) => /settle/.test(n.body)));
});

test("a change with the mail off writes the invoice but sends nothing", async () => {
  const { calls, cancel } = fakes({ sale: BILLABLE, pairs: BILLABLE_PAIRS });

  const out = await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 300 }], mail: false });

  assert.deepEqual(calls, [["amend", "i1"]], "changed, not mailed");
  assert.ok(out.log.some((line) => /was not sent: the buyer keeps the version he has/.test(line)), out.log.join(" | "));
});

test("the mail is on unless it is turned off", async () => {
  const { calls, cancel } = fakes({ sale: BILLABLE, pairs: BILLABLE_PAIRS });

  await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 300 }] });

  assert.deepEqual(calls, [["amend", "i1"], ["mail", "corrected"]]);
});

test("back to the consignor takes the pair off the payout list and leaves the bank's Payment Note alone (CS-008267)", async () => {
  const pairs = [{ ...PAIRS[0], consignor_fulfillment_status: "Ready to Ship", consignor_shipping_status: "Pending" }, PAIRS[1]];
  const { written, cancel } = fakes({ pairs, unitFields: { recA: { "Payment Status": "To Pay", "Payment Note": "€ 110" } } });

  await cancel.cancelPairs(S1, { pair_ids: [P1], reason: "Cancelled before he shipped", outcome: "to_consignor", by: "Dario" });

  const unit = written.find((w) => w.id === "recA").fields;
  assert.equal(unit["Availability Status"], "Inactive");
  assert.equal(unit["Verification Status"], "Cancelled");
  assert.equal(unit["Payment Status"], null);
  assert.equal("Payment Note" in unit, false, "the bank payment code is never written over");
});

test("back to the consignor credits the purchase, settles it on Kruisposten and leaves a note to link them", async () => {
  const pairs = [{ ...PAIRS[0], consignor_fulfillment_status: "Ready to Ship", consignor_shipping_status: "Pending", purchase_expense_id: "707970579" }, PAIRS[1]];
  const db = fakeDb({
    external_sales: [{ ...SALE }],
    external_sale_pairs: pairs.map((pair) => ({ ...pair })),
    external_sale_invoices: INVOICES.map((invoice) => ({ ...invoice })),
    external_sale_invoice_deals: INVOICES.map((invoice) => ({ invoice_id: invoice.id, sale_id: SALE.id })),
    partner_stock: []
  });
  const calls = [];
  const purchases = {
    credit: async ({ expenseId }) => { calls.push(["credit", expenseId]); return { expense_id: "900", expense_number: "IN-0900", original_number: "IN-0707", amount: 110 }; },
    kruispost: async (input) => { calls.push(["kruispost", input.original, input.credit, input.amount]); return ["p1", "p2"]; }
  };
  const airtable = {
    byIds: async (_table, ids) => new Map(ids.map((id) => [id, id === "recA" ? { "Payment Status": "To Pay" } : {}])),
    update: async () => ({})
  };
  const invoicing = {
    credit: async () => ({ credit: "KC202609-2101", of: "KC202609-2100" }),
    invoice: async () => ({ invoices: [] }),
    mailInvoices: async () => ({})
  };
  const cancel = createExternalSalesCancel({ db, airtable, invoicing, purchases });

  await cancel.cancelPairs(S1, { pair_ids: [P1], reason: "Cancelled before he shipped", outcome: "to_consignor", by: "Dario" });

  assert.deepEqual(calls, [["credit", "707970579"], ["kruispost", "IN-0707", "IN-0900", 110]]);
  assert.equal(db.tables.external_sale_pairs.find((p) => p.id === P1).purchase_credit_expense_id, "900");
  assert.ok(db.tables.external_sale_notes.some((n) => /link the two Kruisposten payments/.test(n.body)));

  // Once per pair: asking again credits nothing.
  const again = await cancel.undoPurchaseOf(P1);
  assert.equal(again.already, true);
  assert.equal(calls.length, 2);
});

test("through the returns flow: an unpaid deal settles invoice and credit on Kruisposten, and every pair gets its RET line", async () => {
  const { db, cancel } = fakes({ invoices: [{ ...INVOICES[0], amount_incl_vat: 600 }] });
  const settled = [];
  const handed = [];
  const flow = { cancelExternalPair: async (args) => { handed.push(args); return { row: { return_number: 60 + handed.length } }; } };
  const withFlow = createExternalSalesCancel({
    db,
    airtable: { byIds: async () => new Map(), update: async () => ({}) },
    invoicing: {
      credit: async () => ({ credit: "KC202609-2101", of: "KC202609-2100" }),
      invoice: async () => ({ invoices: [{ invoice_number: "KC202609-2102", amount_incl_vat: 350 }] }),
      mailInvoices: async () => ({}),
      settle: async (args) => { settled.push(args); }
    },
    returnsFlow: () => flow
  });
  void cancel;

  const out = await withFlow.cancelPairs(S1, { pairs: [{ id: P1, outcome: "return" }], reason: "Wrong size", by: "Dario" });
  assert.deepEqual(settled.map((s) => [s.plus, s.minus]), [["KC202609-2100", "KC202609-2101"]]);
  assert.equal(handed.length, 1);
  assert.equal(handed[0].outcome, "return");
  assert.equal(handed[0].books.credit, "KC202609-2101");
  assert.ok(handed[0].books.todos.some((t) => t.kind === "link_kruispost"));
  assert.ok(out.log.some((line) => /RET-61/.test(line)));
});

test("changing the invoice puts the new price on the unit too, without VAT on a 21% sale", async () => {
  const vatPairs = [
    { ...PAIRS[0], selling_price: 175, selling_vat_type: "VAT21" },
    { ...PAIRS[1], selling_price: 150, selling_vat_type: "Margin" }
  ];
  const { written, cancel } = fakes({ pairs: vatPairs });

  await cancel.repricePairs(S1, { pairs: [{ id: P1, price: 211.75 }, { id: P2, price: 160 }] });

  const price = (id) => written.find((w) => w.id === id && "Selling Price" in w.fields)?.fields["Selling Price"];
  assert.equal(price("recA"), 175, "211.75 incl. 21% VAT is 175 on the unit");
  assert.equal(price("recB"), 160, "margin goods keep the gross price");
});

test("a cancel that stopped after the credit picks that credit up when tried again", async () => {
  // EXTD-000189: the credit went through, the pairs were refused. Nothing is
  // open any more, but the rest of the deal still needs its invoice.
  const invoices = [
    { ...INVOICES[0], created_at: "2026-09-20T12:00:00Z" },
    { id: "c1", kind: "credit", invoice_number: "KC202609-2101", vat_route: "Margin", credits_invoice_id: "i1", created_at: "2026-09-24T09:00:00Z" }
  ];
  const { db, calls, cancel } = fakes({ invoices });

  const out = await cancel.cancelPairs(S1, { pair_ids: [P1], outcome: "send_back" });

  // No second credit, but the rest is invoiced again.
  assert.deepEqual(calls, [["invoice", S1]]);
  assert.ok(out.log.some((line) => /KC202609-2101 credits KC202609-2100 \(made by the earlier try\)/.test(line)));
  assert.equal(db.tables.external_sale_pairs.find((p) => p.id === P1).cancel_outcome, "send_back");
});

test("a credit with a cancel or an invoice after it is not left over", async () => {
  const { leftOverCredits } = await import("../admin/externalSalesCancel.js");
  const credit = { id: "c1", kind: "credit", invoice_number: "C", credits_invoice_id: "i1", created_at: "2026-09-24T09:00:00Z" };

  assert.equal(leftOverCredits({ pairs: PAIRS, invoices: [credit] }).length, 1);
  assert.equal(leftOverCredits({ pairs: [{ ...PAIRS[0], cancelled_at: "2026-09-24T09:00:01Z" }], invoices: [credit] }).length, 0);
  assert.equal(leftOverCredits({ pairs: PAIRS, invoices: [credit, { id: "i2", kind: "sale", created_at: "2026-09-24T09:00:02Z" }] }).length, 0);
});
