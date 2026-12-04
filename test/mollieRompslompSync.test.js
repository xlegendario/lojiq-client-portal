import test from "node:test";
import assert from "node:assert/strict";

import { mollieIdIn, paymentFor, syncMollieToRompslomp, MOLLIE_ACCOUNT_PATH } from "../admin/mollieRompslompSync.js";
import { indexDocuments, parseBankLine, planLinks, ING_PATH, MOLLIE_PATH } from "../admin/rompslompLinking.js";

const tx = (id, cd, value, description, name, iban, processedAt = "2026-12-04T22:30:00Z") => ({
  id, creditDebitIndicator: cd, type: "bank-transfer", amount: { currency: "EUR", value }, description, counterparty: { name, identifier: iban }, processedAt
});

test("a Mollie transaction is written as an ING-style line, on the Amsterdam day", () => {
  const p = paymentFor(tx("batr_A1", "debit", "100.00", "ORD-030001 CS-10001", "Anna", "NL21INGB0109644271"));
  assert.equal(p.amount, -100);
  assert.equal(p.paidAt, "2026-12-04");
  assert.equal(p.description, "Naam: AnnaOmschrijving: ORD-030001 CS-10001IBAN: NL21INGB0109644271Kenmerk: batr_A1");
  const b = parseBankLine(p.description);
  assert.deepEqual([b.name, b.about, b.iban, b.kenmerk], ["Anna", "ORD-030001 CS-10001", "NL21INGB0109644271", "batr_A1"]);
  assert.equal(mollieIdIn(p.description), "batr_A1");
  // 23:30 in Amsterdam is the next day.
  assert.equal(paymentFor(tx("batr_A2", "credit", "1", "x", "y", "", "2026-12-04T23:30:00Z")).paidAt, "2026-12-05");
});

test("sync writes only the transactions not on the Mollie account yet", async () => {
  const created = [];
  const rompslomp = {
    async accounts() { return [{ id: 510476447, path: MOLLIE_ACCOUNT_PATH }, { id: 935033183, path: ING_PATH }]; },
    async read() {
      return { payments: [
        { account_id: 510476447, description: "Naam: AOmschrijving: xKenmerk: batr_OLD", paid_at: "2026-12-04T00:00:00.000+01:00" },
        { account_id: 935033183, description: "Naam: AOmschrijving: xKenmerk: batr_NEW", paid_at: "2026-12-04T00:00:00.000+01:00" }
      ] };
    },
    async createPayment(p) { created.push(p); return { id: 99 }; }
  };
  const mollie = { async listTransactions() { return [tx("batr_OLD", "credit", "5.00", "a", "b", ""), tx("batr_NEW", "debit", "2.50", "c", "d", ""), { ...tx("batr_PENDING", "debit", "1", "e", "f", ""), processedAt: null }]; } };

  const dry = await syncMollieToRompslomp({ mollie, rompslomp, dry: true });
  assert.deepEqual(dry.written.map((w) => w.id), ["batr_NEW"]);
  assert.equal(created.length, 0);

  const real = await syncMollieToRompslomp({ mollie, rompslomp });
  assert.equal(real.present, 1);
  assert.deepEqual(created, [{ amount: -2.5, description: "Naam: dOmschrijving: cKenmerk: batr_NEW", accountId: 510476447, paidAt: "2026-12-04" }]);
});

const pay = (id, amount, description, account, paid_at = "2026-12-04T00:00:00.000+01:00") => ({ id, amount: String(amount), description, account_path: account, paid_at });
const line = (description, ex) => ({ description, price_without_vat: String(ex), vat_amount: "0", quantity: "1", price_with_vat: String(ex) });

test("Mollie lines are linked like ING lines; Mollie ↔ ING goes to Kruisposten when both sides are there", () => {
  const docs = indexDocuments({
    expenses: [{ id: 10, date: "2026-12-03", cached_contact: { name: "Anna" }, invoice_lines: [line("Purchase Order ORD-030001", 100)] }],
    unpaidExpenseIds: new Set([10])
  });
  const toIng = pay(1, -50, "Naam: Payout by Kickz CaviarOmschrijving: Test paymentIBAN: NL21INGB0109644271Kenmerk: batr_B", MOLLIE_PATH);
  const fromMollie = pay(2, 50, "Naam: Payout by Kickz Caviar B.V.Omschrijving: Test paymentIBAN: NL05MLLE0817906495Datum/Tijd: 04-12-2026 09:41:30Valutadatum: 04-12-2026", ING_PATH);
  const lonely = pay(3, -0.01, "Naam: Payout by Kickz Caviar B.V.Omschrijving: TestIBAN: NL21INGB0109644271Kenmerk: batr_C", MOLLIE_PATH);
  const seller = pay(4, -100, "Naam: AnnaOmschrijving: ORD-030001 CS-10001IBAN: NL21INGB0109644271Kenmerk: batr_D", MOLLIE_PATH);
  const settlement = pay(5, 11702.07, "Naam: Stichting Mollie PaymentsOmschrijving: REF T19561756.2612.02IBAN: NL61MLLE9000000017Kenmerk: batr_E", MOLLIE_PATH);

  // Anna's IBAN is ING's here on purpose: only our own IBAN on the OTHER account counts as a transfer between us.
  const sellerElsewhere = { ...seller, description: seller.description.replace("NL21INGB0109644271", "NL91ABNA0417164300") };
  const plan = planLinks({ payments: [toIng, fromMollie, lonely, sellerElsewhere, settlement], allPayments: [toIng, fromMollie, lonely, sellerElsewhere], docs });

  const by = Object.fromEntries(plan.link.map((r) => [r.payment_id, r]));
  assert.equal(by[1].rule, "own_transfer");
  assert.equal(by[1].account, "Mollie");
  assert.equal(by[1].reference, "Overboeking eigen rekening naar ING");
  assert.equal(by[2].rule, "own_transfer");
  assert.equal(by[2].reference, "Overboeking eigen rekening van Mollie");
  assert.equal(by[4].rule, "bank_expense");
  assert.match(plan.review.find((r) => r.payment_id === 3).reason, /no line of € 0\.01 on the other account/);
  // A payout without its Kruisposten payments: molliePayoutBooking.js writes those first.
  assert.equal(plan.skipped["Mollie payout not written"], 1);
});
