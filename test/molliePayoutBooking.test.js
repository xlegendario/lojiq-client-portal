import test from "node:test";
import assert from "node:assert/strict";
import { MOLLIE_CAPITAL, planPayout, settlementParts, settlementRefIn, splitRepayment, writeMolliePayouts } from "../admin/molliePayoutBooking.js";
import { indexDocuments, planLinks } from "../admin/rompslompLinking.js";

// stl_iuwqmg, 04-12-2026, as Mollie gives it.
const settlement = {
  id: "stl_iuwqmg",
  reference: "19561756.2612.02",
  settledAt: "2026-12-04T04:00:00+00:00",
  amount: { value: "11702.07", currency: "EUR" },
  periods: {
    2026: {
      11: { costs: [{ description: "Invoice Compensation", amountGross: { value: "-0.2500" } }] },
      12: {
        costs: [
          { description: "Bank transfer", amountGross: { value: "0.9075" } },
          { description: "iDEAL", amountGross: { value: "1.1616" } },
          { description: "Rounding differences", amountGross: { value: "0.0309" } }
        ],
        revenue: [
          { description: "Bank transfer", amountGross: { value: "11840.7200" } },
          { description: "iDEAL", amountGross: { value: "3764.5100" } },
          { description: "Mollie Capital repayments", amountGross: { value: "-3901.3100" } }
        ]
      }
    }
  }
};

test("settlement parts: payments, repayment and costs add up to the payout", () => {
  const p = settlementParts(settlement);
  assert.deepEqual(p, { id: "stl_iuwqmg", reference: "19561756.2612.02", date: "2026-12-04", net: 11702.07, payments: 15605.23, repayment: 3901.31, costs: 1.85 });
  assert.equal(Math.round((p.payments - p.repayment - p.costs) * 100), 1170207);
});

test("reference from the bank line, ING and Mollie account alike", () => {
  assert.equal(settlementRefIn("Naam: Stichting Mollie PaymentsOmschrijving: REF T19561756.2612.01IBAN: NL70CITI2032329018Kenmerk: T19561756.2612.01"), "19561756.2612.01");
  assert.equal(settlementRefIn("Naam: Stichting Mollie PaymentsOmschrijving: REF T19561756.2612.02IBAN: NL61MLLE9000000017Kenmerk: batr_x"), "19561756.2612.02");
  assert.equal(settlementRefIn("Naam: UNION Amsterdam via Stichting Mollie Payments"), "");
});

test("repayment split: interest over the running total comes to the fee exactly", () => {
  const total = MOLLIE_CAPITAL.principal + MOLLIE_CAPITAL.fee;
  let before = 0;
  let interest = 0;
  let principal = 0;
  for (const amount of [678.73, 3204.75, 1033.56, 244.33, 1307.08, 1997.07, 671.51, 1285.58, 3901.31, 8271.08]) {
    const s = splitRepayment(amount, before);
    assert.equal(Math.round((s.principal + s.interest) * 100), Math.round(amount * 100));
    interest += s.interest;
    principal += s.principal;
    before = Math.round((before + amount) * 100) / 100;
  }
  assert.equal(Math.round(before * 100), total * 100);
  assert.equal(Math.round(interest * 100), 259500);
  assert.equal(Math.round(principal * 100), 2000000);
  assert.match(splitRepayment(0.01, total).error, /more than/);
});

const invoice = (number, open, description = "") => ({ id: Number(number.replace(/\D/g, "")), invoice_number: number, open_amount: String(open), price_with_vat: String(open), description, date: "2026-12-01", cached_contact: { name: "Store" } });

test("a payout becomes one line per invoice, costs, principal and interest, adding up to the bank line", () => {
  const parts = { reference: "19561756.2612.02", date: "2026-12-04", net: 7480, payments: 10000, repayment: 2500, costs: 20 };
  const docs = indexDocuments({ invoices: [invoice("KC202612-0001", 6000), invoice("KC202612-0002", 1000), invoice("KC202612-0003", 3000, "MWTB-000600")] });
  const payments = [
    { payment_id: "tr_1", amount: 7000, batch: "PAYB-000300", lines: [{ kind: "order", what: "ORD-1", invoice: "KC202612-0001" }, { kind: "order", what: "ORD-2", invoice: "KC202612-0002" }] },
    { payment_id: "tr_2", amount: 3000, batch: "PAYB-000301", lines: [{ kind: "member_wtb", what: "MWTB-000600", invoice: "" }] }
  ];
  const plan = planPayout({ parts, payments, docs, repaidBefore: 0 });
  assert.equal(plan.error, undefined);
  const split = splitRepayment(2500, 0);
  assert.deepEqual(plan.lines.map((l) => [l.amount, l.description]), [
    [6000, "Mollie payout 19561756.2612.02: KC202612-0001 (PAYB-000300)"],
    [1000, "Mollie payout 19561756.2612.02: KC202612-0002 (PAYB-000300)"],
    [3000, "Mollie payout 19561756.2612.02: KC202612-0003 (PAYB-000301)"],
    [-20, "Mollie payout 19561756.2612.02: kosten"],
    [-split.principal, "Mollie payout 19561756.2612.02: aflossing Mollie Capital"],
    [-split.interest, "Mollie payout 19561756.2612.02: rente Mollie Capital"]
  ]);
  assert.equal(Math.round(plan.lines.reduce((s, l) => s + l.amount, 0) * 100), 748000);
});

test("nothing is planned for a payout that is not explained to the cent", () => {
  const parts = { reference: "R", date: "2026-12-04", net: 98, payments: 100, repayment: 0, costs: 2 };
  const docs = indexDocuments({ invoices: [invoice("KC202612-0001", 90)] });
  const one = (extra) => [{ payment_id: "tr_1", amount: 100, batch: "PAYB-1", lines: [{ what: "ORD-1", invoice: "KC202612-0001" }], ...extra }];
  assert.match(planPayout({ parts, payments: one(), docs }).error, /open for € 90.00/);
  assert.match(planPayout({ parts, payments: [{ payment_id: "tr_9", amount: 100, batch: "", description: "Lojiq PAYB-000999" }], docs }).error, /belongs to no batch/);
  assert.match(planPayout({ parts: { ...parts, payments: 120 }, payments: one(), docs }).error, /refund or chargeback/);
  assert.match(planPayout({ parts, payments: one(), docs: indexDocuments({ invoices: [invoice("KC202612-0001", 100)] }), claimed: new Set(["KC202612-0001"]) }).error, /paid twice/);
});

test("writer: a payout's lines are written once, and the linking books them and the bank line", async () => {
  const bank = { id: 1, amount: 98, paid_at: "2026-12-04T00:00:00.000+01:00", account_path: "activa.liquid_assets.bank_zakelijk_ing_custom", description: "Naam: Stichting Mollie PaymentsOmschrijving: REF T19561756.2612.09IBAN: NL70CITI2032329018Kenmerk: T19561756.2612.09" };
  const loan = { id: 2, amount: 20000, paid_at: "2026-11-05T00:00:00.000+01:00", account_path: "activa.liquid_assets.bank_zakelijk_ing_custom", description: "Naam: YL VIII SARLOmschrijving:YL60516033FND//Funding for MollieCapital60516033//leaveEmptyIBAN: DK2989000000032212" };
  const docs = indexDocuments({ invoices: [invoice("KC202612-0001", 100)] });
  const st = { id: "stl_x", reference: "19561756.2612.09", settledAt: "2026-12-04T04:00:00Z", amount: { value: "98.00" }, periods: { 2026: { 12: { revenue: [{ description: "iDEAL", amountGross: { value: "100" } }], costs: [{ description: "iDEAL", amountGross: { value: "2" } }] } } } };
  const written = [];
  const deps = {
    mollie: async () => ({ _embedded: { settlements: [st] }, _links: {} }),
    store: { batchIndex: async () => ({}), get: async () => ({ payments: [{ payment_id: "tr_1", amount: 100, batch: "PAYB-1", lines: [{ what: "ORD-1", invoice: "KC202612-0001" }] }] }) },
    rompslomp: { createPayment: async (p) => { written.push(p); return { id: 100 + written.length }; } }
  };
  const kruisposten = { id: 950141831, path: "activa.liquid_assets.kruisposten_custom" };
  const out = await writeMolliePayouts({ deps, unbooked: [bank, loan], allPayments: [], docs, kruisposten, dry: false });
  assert.deepEqual(written.map((p) => [p.amount, p.description, p.accountId, p.paidAt]), [
    [100, "Mollie payout 19561756.2612.09: KC202612-0001 (PAYB-1)", 950141831, "2026-12-04"],
    [-2, "Mollie payout 19561756.2612.09: kosten", 950141831, "2026-12-04"]
  ]);
  // Written before: not again.
  const again = await writeMolliePayouts({ deps, unbooked: [bank], allPayments: out.made, docs, kruisposten, dry: false });
  assert.equal(again.made.length, 0);

  const plan = planLinks({ payments: [bank, loan, ...out.made], allPayments: out.made, docs, lookups: {} });
  const rules = plan.link.map((r) => [r.rule, r.amount, r.target.label || r.target.number]);
  assert.deepEqual(rules.sort(), [
    ["mollie_account", -2, "Mollie fees"],
    ["mollie_bank", 98, "Kruisposten"],
    ["mollie_capital_loan", 20000, "Lening Mollie Capital"],
    ["mollie_document", 100, "KC202612-0001"]
  ].sort());
  assert.deepEqual(plan.review, []);
});
