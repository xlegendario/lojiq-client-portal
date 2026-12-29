import test from "node:test";
import assert from "node:assert/strict";

import { batchIdIn, cardTime, expenseTotal, indexDocuments, invoiceNumbersIn, namesMatch, parseBankLine, paymentCodesIn, planLinks, sneakerAskOrderNumber, KRUISPOSTEN_PATH, ING_PATH, MOLLIE_PATH } from "../admin/rompslompLinking.js";
import { choosePick, createRompslompWeb, formErrors, loadLookups, markRefunded, modalBody, parsePaymentRows, parsePickRows, runLinking, searchFor, webAmount } from "../admin/rompslompWeb.js";

const cents = (n) => Math.round(Number(n) * 100);
const line = (description, ex, vat = 0, qty = 1) => ({ description, price_without_vat: String(ex), vat_amount: String(vat), quantity: String(qty), price_with_vat: String(ex + vat) });
const invoice = (id, number, open, contact, description = "") => ({ id, invoice_number: number, open_amount: String(open), cached_contact: { name: contact }, description, date: "2026-10-15" });
const expense = (id, label, total, contact, date = "2026-11-03") => ({ id, date, cached_contact: { name: contact }, invoice_lines: [line(label, total)] });
const pay = (id, amount, description, account = ING_PATH, paid_at = "2026-11-12T00:00:00.000+01:00") => ({ id, amount: String(amount), description, account_path: account, paid_at });

test("bank line text is split into name, description and kenmerk", () => {
  const b = parseBankLine("Naam: WOOVIN B.V.Omschrijving: Payout 7440 - UNIONAmsterdamIBAN: NL44RABO0339087692Kenmerk: PAYOUT-7440Valutadatum: 11-11-2026");
  assert.equal(b.name, "WOOVIN B.V.");
  assert.equal(b.about, "Payout 7440 - UNIONAmsterdam");
  assert.equal(b.kenmerk, "PAYOUT-7440");
  assert.equal(parseBankLine("Naam: XOmschrijving: ORD-1Reden: Bank begunstigde niet bereikbaar").returned, true);
});

test("references are read the ways people write them", () => {
  assert.deepEqual(invoiceNumbersIn("Factuur KC202610 2279"), ["KC202610-2279"]);
  assert.deepEqual(invoiceNumbersIn("Payment invoiceKC202610-2349, KC202610-2256"), ["KC202610-2349", "KC202610-2256"]);
  assert.equal(sneakerAskOrderNumber("PO-20261028-040-.176299"), "176299");
  assert.deepEqual(paymentCodesIn("MON20260211"), ["MON20260211"]);
  assert.deepEqual(paymentCodesIn("AKA20260808-1"), ["AKA20260808-1"]);
});

test("names match on a distinctive word, not on legal forms", () => {
  assert.ok(namesMatch("Dominicks Distributor Keresekedelmi es Szolgaltato", "Dominicks Distributor Bt"));
  assert.ok(namesMatch("CREATOR FLYWHEEL BV", "Creator Flywheel B.V."));
  assert.ok(namesMatch("Kicks by Mattie", "KicksbyMattie B.V."));
  assert.ok(!namesMatch("SAS SNEAK BY BRICK", "Etienne Leconte"));
  assert.ok(!namesMatch("ALC Select Store SL", "Emanuele De Martino"));
});

test("an expense's total is Rompslomp's: per VAT rate, excl. VAT x (1 + rate), rounded once", () => {
  const at21 = (ex, vat) => ({ ...line("fee", ex, vat), vat_rate: "0.21" });
  assert.equal(expenseTotal({ invoice_lines: [at21(12.33, 2.59), at21(1.1, 0.23)] }), 16.25);
  // Woovin #7459: 717,42 excl. at 21% is 868,08 in Rompslomp, Woovin's invoice 868,05.
  assert.equal(expenseTotal({ invoice_lines: [at21(717.42, 150.63)] }), 868.08);
  assert.equal(expenseTotal({ invoice_lines: [at21(717.42, 150.63), { ...line("afronding btw", -0.03), vat_rate: "0.0" }] }), 868.05);
});

test("plan: our Kruisposten, bank lines and Woovin, only when certain", () => {
  const docs = indexDocuments({
    invoices: [
      invoice(1, "KC202611-2672", 118.75, "Store A"),
      { ...invoice(2, "KC202611-2673", -118.75, "Store A"), payment_status: "overpaid" },
      invoice(3, "KC202610-2280", 150, "ALC SELECT STORE SL", "ORD-028551"),
      invoice(4, "KC202610-2384", 148, "SneakerAsk"),
      invoice(5, "KC202610-2290", 0, "ALC SELECT STORE SL")
    ],
    expenses: [
      expense(10, "Purchase Order ORD-030979", 100, "Zhuoyi"),
      expense(11, "Credit Purchase Order ORD-030979", -100, "Zhuoyi"),
      expense(12, "Purchase Order ORD-029187", 110, "KicksbyMattie B.V."),
      expense(13, "Purchase Order ORD-030090", 110, "KicksbyMattie B.V."),
      { id: 14, date: "2026-11-11", cached_contact: { name: "WOOVIN B.V." }, invoice_lines: [{ ...line("Woovin payout invoice #7459 � ORD-030168 � transaction fee", 717.42, 150.63), vat_rate: "0.21" }, { ...line("Woovin payout invoice #7459 � afronding btw", -0.03), vat_rate: "0.0" }] }
    ],
    unpaidExpenseIds: new Set([10, 12, 13, 14])
  });
  const woovin = [pay(30, 118.75, "Woovin payout #7459: KC202611-2672 (ORD-1)", KRUISPOSTEN_PATH), pay(31, -868.05, "Woovin payout #7459: kosten payout invoice #7459", KRUISPOSTEN_PATH)];
  const payments = [
    pay(20, 118.75, "Kruispost ORD-032613: KC202611-2672 (factuur KC202611-2672 tegen credit KC202611-2673)", KRUISPOSTEN_PATH),
    pay(21, -118.75, "Kruispost ORD-032613: KC202611-2673 (factuur KC202611-2672 tegen credit KC202611-2673)", KRUISPOSTEN_PATH),
    pay(22, 100, "Kruispost ORD-030979: Credit Purchase Order ORD-030979 (inkoop Purchase Order ORD-030979 tegen credit Credit Purchase Order ORD-030979)", KRUISPOSTEN_PATH),
    pay(23, 150, "Naam: ALC SELECT STORE SLOmschrijving: Invoice KC202610 2280IBAN: ES57"),
    pay(24, 148, "Naam: SneakerAskOmschrijving:PO-20261028-040-.176299IBAN: NL53"),
    pay(25, -110, "Naam: KicksbyMattie B.V.Omschrijving: ORD-029187IBAN: NL21"),
    pay(26, -110, "Naam: Someone ElseOmschrijving: ORD-030090IBAN: NL21"),
    pay(27, -150, "Naam: Dominicks DistributorOmschrijving: ORD-028743IBAN: BEReden: Bank begunstigde niet bereikbaar"),
    pay(28, 9612.51, "Naam: Stichting Mollie PaymentsOmschrijving: REF T19561756"),
    pay(29, 100, "Naam: ALC SELECT STORE SLOmschrijving: Factuur KC202610 2290IBAN: ES57"),
    pay(32, -749.3, "Naam: WOOVIN B.V.Omschrijving: Payout 7459 - UNIONIBAN: NL44Kenmerk: PAYOUT-7459"),
    ...woovin
  ];
  const plan = planLinks({
    payments,
    allPayments: payments,
    docs,
    lookups: { shopifyOrder: new Map([["176299", { orderId: "ORD-030199", invoiceNumber: "KC202610-2384" }]]) }
  });
  const by = new Map(plan.link.map((r) => [r.payment_id, r]));
  // 30 and 20 both pay KC202611-2672: neither is certain.
  assert.ok(!by.has(20) && !by.has(30));
  assert.equal(by.get(21).target.number, "KC202611-2673");
  assert.equal(by.get(22).target.id, 11);
  assert.equal(by.get(23).target.number, "KC202610-2280");
  assert.equal(by.get(24).rule, "sneakerask");
  assert.equal(by.get(25).target.id, 12);
  assert.equal(by.get(31).target.id, 14);
  assert.equal(by.get(32).rule, "woovin_bank");
  const why = new Map(plan.review.map((r) => [r.payment_id, r.reason]));
  assert.match(why.get(26), /name/);
  assert.match(why.get(27), /returned/);
  assert.match(why.get(29), /already paid/);
  assert.match(why.get(20), /2 payments point to KC202611-2672/);
  assert.equal(plan.skipped["Mollie (out of scope)"], 1);
});

test("a Woovin bank line waits until its Kruisposten add up", () => {
  const docs = indexDocuments({ invoices: [], expenses: [], unpaidExpenseIds: new Set() });
  const bank = pay(1, 100, "Naam: WOOVIN B.V.Omschrijving: Payout 7500IBAN: NLKenmerk: PAYOUT-7500");
  const plan = planLinks({ payments: [bank], allPayments: [bank, pay(2, 99.99, "Woovin payout #7500: KC1 (x)", KRUISPOSTEN_PATH)], docs });
  assert.equal(plan.link.length, 0);
  assert.match(plan.review[0].reason, /add up to € 99.99/);
});

// --- web pages, as Rompslomp sent them on 14-11-2026 (trimmed)

const PAYMENT_ROW = `<tr class="payment"> <td> <div class="styled-checkbox"> <input class="selection_checkbox form-control" id="check26010190" type="checkbox" value="26010190"> </div> </td> <td> <div class="small"> 13/11/2026 P20261105674 </div> <div class="label neutral"> Kruisposten </div> </td> <td class="breakable"> <strong>Kruispost ORD-030979: Credit Purchase Order ORD-030979 (inkoop Purchase Order ORD-030979 tegen credit Credit Purchase Order ORD-030979)</strong> </td> <td></td> <td align="right" style="min-width: 110px;"> <div class="visible-xs"> Bedrag: </div> <strong><span class="currency_amount pos">€ 100,00 &uarr;</span></strong> <div class="small"> Nog in te boeken: <span class="currency_amount pos">€ 100,00 &uarr;</span> </div> </td> <td><a class="btn btn-primary btn-sm " data-remote="true" href="/ondernemingen/payout-by-kickz-caviar-b-v/betalingen/26010190/book?payment_account_id=kruisposten">Inboeken</a></td></tr>`;

const PICK = `<tr id="expense_5831fe9a" class="odd"><td class="small">13/11/2026</td> <td> <div class="small"> <a href="/x">Zhuoyi</a> </div> </td> <td class="truncate"> <a href="/ondernemingen/payout-by-kickz-caviar-b-v/kosten/pick">Credit Purchase Order ORD-030979</a> <br> <div class="label-holder" id="expense_5831fe9a_paid_label_holder"> <div class="label yellow"><a data-remote="true" href="/x">Nog niet betaald</a></div> </div> </td> <td align="right" class="currency_amount"> <div class="with_vat">-€ 100,00</div> </td> <td align="right" class="currency_amount"> <a class="btn btn-primary" data-pick-expense="26755169" href="#">Kiezen</a> </td> </tr><tr id="expense_03afa6a3" class="even"><td class="small">03/11/2026</td> <td> <div class="small"> <a href="/x">Zhuoyi</a> </div> </td> <td class="truncate"> <a href="/x">Purchase Order ORD-030979</a> <br> <div class="label-holder" id="expense_03afa6a3_paid_label_holder"> <div class="label yellow"><a data-remote="true" href="/x">Nog niet betaald</a></div> </div> </td> <td align="right" class="currency_amount"> <div class="with_vat">€ 100,00</div> </td> <td><a class="btn btn-primary" data-pick-expense="26730291" href="#">Kiezen</a> </td> </tr></table>`;

const PICK_EARNING = `<tr id="earning_d44e" class="odd"><td class="small"> 15/10/2026 <br> <a href="/x">KC202610-2280</a> </td> <td> <div class="small"> <a href="/x"> ALC SELECT STORE SL</a> </div> </td> <td class="truncate"> <a data-swipe-left="true" href="/x">ORD-028551</a> <br> <div class="label-holder" id="earning_d44e_paid_label_holder"> <div class="label red"><a data-remote="true" href="/x">Nog niet betaald: verlopen</a></div> </div> </td> <td align="right" class="currency_amount"> <div class="with_vat">€ 150,00</div> </td> <td><a class="btn btn-primary" data-pick-earning="28096588" href="#">Kiezen</a> </td> </tr></table>`;

test("web amounts keep their sign", () => {
  assert.equal(webAmount("€ 1.576,21 ↑"), 1576.21);
  assert.equal(webAmount("-€ 100,00"), -100);
  assert.equal(webAmount("€ 868,05 &darr;"), -868.05);
});

test("the payments list is read row by row", () => {
  const [row] = parsePaymentRows(PAYMENT_ROW);
  assert.deepEqual(row, { id: "26010190", date: "2026-11-13", description: "Kruispost ORD-030979: Credit Purchase Order ORD-030979 (inkoop Purchase Order ORD-030979 tegen credit Credit Purchase Order ORD-030979)", amount: 100, left: 100 });
});

test("pick lists give id, label, status and amount", () => {
  const body = modalBody(`window.modal.open(${JSON.stringify({ body: PICK, name: "pick" })});`);
  const rows = parsePickRows(body, "expense");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { id: "26755169", date: "2026-11-13", number: "", contact: "Zhuoyi", label: "Credit Purchase Order ORD-030979", status: "Nog niet betaald", amount: -100 });
  const [earning] = parsePickRows(PICK_EARNING, "earning");
  assert.equal(earning.number, "KC202610-2280");
  assert.equal(earning.amount, 150);
  assert.match(earning.status, /^Nog niet betaald/);
});

test("the planned document is chosen on the web only when it is the same one", () => {
  const rows = parsePickRows(PICK, "expense");
  const credit = { amount: 100, target: { kind: "expense", number: "Credit Purchase Order ORD-030979", date: "2026-11-13" } };
  assert.equal(choosePick(rows, credit).pick.id, "26755169");
  const purchase = { amount: -100, target: { kind: "expense", number: "Purchase Order ORD-030979", date: "2026-11-03" } };
  assert.equal(choosePick(rows, purchase).pick.id, "26730291");
  assert.match(choosePick(rows, { ...purchase, amount: -90 }).error, /expected € 90.00/);
  const paid = rows.map((r) => ({ ...r, status: "Betaald" }));
  assert.match(choosePick(paid, purchase).error, /Betaald/);
  const inv = { amount: 150, target: { kind: "invoice", number: "KC202610-2280", open: 150 } };
  assert.equal(choosePick(parsePickRows(PICK_EARNING, "earning"), inv).pick.id, "28096588");
});

test("a payment is searched by its kenmerk, description or Kruispost head", () => {
  assert.equal(searchFor({ account: "ING", description: "Naam: WOOVIN B.V.Omschrijving: Payout 7440IBAN: NLKenmerk: PAYOUT-7440Valutadatum: 1" }), "PAYOUT-7440");
  assert.equal(searchFor({ account: "ING", description: "Naam: KicksbyMattie B.V.Omschrijving: ORD-029187IBAN: NL21" }), "ORD-029187");
  assert.equal(searchFor({ account: "Kruisposten", description: "Kruispost ORD-1: KC1 (factuur …)" }), "Kruispost ORD-1: KC1");
});

test("a run books only what is planned, and only what the web confirms", async () => {
  const pages = {
    "/payments?selection=unbooked": { payments: [pay(25, -110, "Naam: KicksbyMattie B.V.Omschrijving: ORD-029187IBAN: NL21")] },
    "/sales_invoices?selection=all": { sales_invoices: [] },
    "/expenses?selection=all": { expenses: [expense(12, "Purchase Order ORD-029187", 110, "KicksbyMattie B.V.", "2026-10-23")] },
    "/expenses?selection=unpaid": { expenses: [{ id: 12 }] },
    "/payments?selection=all": { payments: [] }
  };
  const rompslomp = { read: async (path) => (path.includes("page=1&") ? pages[path.split("&page=")[0]] : { payments: [], expenses: [], sales_invoices: [] }) };
  const booked = [];
  const web = {
    configured: true,
    payments: async () => [{ id: "999", date: "2026-11-12", amount: -110, left: -110, description: "Naam: KicksbyMattie B.V.Omschrijving: ORD-029187IBAN: NL21" }],
    pick: async () => [{ id: "777", date: "2026-10-23", label: "Purchase Order ORD-029187", status: "Nog niet betaald", amount: 110 }],
    book: async (id, what) => { booked.push([id, what]); return { ok: true, body: "window.nextMutation()" }; }
  };
  const dry = await runLinking({ deps: { rompslomp, web, airtable: null }, dry: true });
  assert.equal(dry.planned, 1);
  assert.equal(booked.length, 0);
  const real = await runLinking({ deps: { rompslomp, web, airtable: null }, dry: false });
  assert.equal(real.linked.length, 1);
  assert.deepEqual(booked, [["999", { expenseId: "777" }]]);
});

test("a 21% document is matched on its amount incl. VAT", () => {
  const row = `<tr id="earning_5934" class="odd"><td class="small"> 28/10/2026 <br> <a href="/x">KC202610-2708</a> </td> <td> <div class="small"> <a href="/x">Store</a> </div> </td> <td class="truncate"> <a href="/x">ORD-1</a> <br> <div class="label-holder" id="earning_5934_paid_label_holder"> <div class="label yellow"><a href="/x">Nog niet betaald</a></div> </div> </td> <td align="right" class="currency_amount"> <div class="with_vat">€ 95,87</div> <div class="without_vat"> € 116,00 <br> incl. btw </div> </td> <td><a class="btn btn-primary" data-pick-earning="28404232" href="#">Kiezen</a> </td> </tr></table>`;
  assert.equal(parsePickRows(row, "earning")[0].amount, 116);
});

test("a Payment Note pays several purchases of one seller when they add up to the cent", () => {
  const docs = indexDocuments({
    invoices: [],
    expenses: [expense(1, "Purchase Order ORD-1", 100, "Shanghai Panyao"), expense(2, "Purchase Order ORD-2", 155, "Shanghai Panyao"), expense(3, "Purchase Order ORD-3", 90, "Other")],
    unpaidExpenseIds: new Set([1, 2, 3])
  });
  const p = (id, amount, code) => pay(id, amount, `Naam: Xinyi LiuOmschrijving: ${code}IBAN: ES92`);
  const units = (...list) => list.map(([orderId, price]) => ({ unit: `CS-${orderId}`, orderId, price }));
  const plan = planLinks({
    payments: [p(1, -255, "AKA20261805"), p(2, -250, "AKA20261806"), p(3, -190, "AKA20261807"), p(4, -255, "AKA20261808")],
    allPayments: [pay(9, 100, "Kruispost ORD-2/ORD-7: Credit Purchase Order ORD-7 (inkoop …)", KRUISPOSTEN_PATH)],
    docs,
    lookups: { paymentCode: new Map([
      ["AKA20261805", units(["ORD-1", 100], ["ORD-1b", 155])],
      ["AKA20261806", units(["ORD-1", 100], ["ORD-2", 150])],
      ["AKA20261807", units(["ORD-1", 100], ["ORD-3", 90])],
      ["AKA20261808", units(["ORD-1", 100], ["ORD-2", 155])]
    ]) }
  });
  const why = new Map(plan.review.map((r) => [r.payment_id, r.reason]));
  assert.match(why.get(1), /no expense "Purchase Order ORD-1b"/);
  assert.match(why.get(2), /add up to € 250.00, the payment is € 250.00|ORD-2/);
  assert.match(why.get(3), /2 contacts/);
  assert.match(why.get(4), /ORD-2 took part in a return swap/);
});

test("a bulk payment is booked purchase by purchase, and stops when Rompslomp books otherwise", async () => {
  const expenses = [expense(1, "Purchase Order ORD-1", 100, "Shanghai Panyao", "2026-05-01"), expense(2, "Purchase Order ORD-2", 155, "Shanghai Panyao", "2026-05-02")];
  const bankText = "Naam: Xinyi LiuOmschrijving: AKA20261805IBAN: ES92";
  const pages = {
    "/payments?selection=unbooked": { payments: [pay(1, -255, bankText)] },
    "/sales_invoices?selection=all": { sales_invoices: [] },
    "/expenses?selection=all": { expenses },
    "/expenses?selection=unpaid": { expenses: [{ id: 1 }, { id: 2 }] },
    "/payments?selection=all": { payments: [] }
  };
  const rompslomp = { read: async (path) => (path.includes("page=1&") ? pages[path.split("&page=")[0]] : { payments: [], expenses: [], sales_invoices: [] }) };
  const airtable = { select: async (table) => table === "Inventory Units"
    ? { records: [{ id: "a", fields: { "Item ID": "CS-1", "Payment Note": "255 (AKA20261805)", "Final Purchase Price": 100, "External Deal ID": "ORD-1" } }, { id: "b", fields: { "Item ID": "CS-2", "Payment Note": "255 (AKA20261805)", "Final Purchase Price": 155, "External Deal ID": "ORD-2" } }] }
    : { records: [] } };
  const make = (leftAfter) => {
    let left = -255;
    const booked = [];
    return {
      booked,
      web: {
        configured: true,
        payments: async () => [{ id: "50", date: "2026-11-12", amount: -255, left, description: bankText }],
        pick: async (kind, id, q) => [
          { id: "701", date: "2026-05-01", label: "Purchase Order ORD-1", status: "Nog niet betaald", amount: 100 },
          { id: "702", date: "2026-05-02", label: "Purchase Order ORD-2", status: "Nog niet betaald", amount: 155 }
        ].filter((r) => r.label === q),
        book: async (id, what) => { booked.push(what.expenseId); left = leftAfter(left, what.expenseId); return { ok: true, body: "window.nextMutation()" }; }
      }
    };
  };
  const good = make((left, e) => left + (e === "701" ? 100 : 155));
  const out = await runLinking({ deps: { rompslomp, web: good.web, airtable }, dry: false });
  assert.equal(out.linked.length, 1);
  assert.deepEqual(good.booked, ["701", "702"]);

  const greedy = make(() => 0); // the whole payment on the first purchase
  const bad = await runLinking({ deps: { rompslomp, web: greedy.web, airtable }, dry: false });
  assert.equal(bad.linked.length, 0);
  assert.deepEqual(greedy.booked, ["701"]);
  assert.match(bad.failed[0].reason, /booked 0 of 2/);

  // Rompslomp answers a part booking without nextMutation(): the amount left decides.
  const quiet = make((left, e) => left + (e === "701" ? 100 : 155));
  let qLeft = -255;
  quiet.web.book = async (id, what) => { quiet.booked.push(what.expenseId); qLeft += what.expenseId === "701" ? 100 : 155; return { ok: false, body: "<form>" }; };
  quiet.web.payments = async () => (cents(qLeft) ? [{ id: "50", date: "2026-11-12", amount: -255, left: qLeft, description: bankText }] : []);
  const q = await runLinking({ deps: { rompslomp, web: quiet.web, airtable }, dry: false });
  assert.equal(q.linked.length, 1);
  assert.deepEqual(quiet.booked, ["701", "702"]);

  // Stopped half-way: ORD-1 is paid and the payment has ORD-2 left; only ORD-2 is booked.
  const resumed = [];
  let rLeft = -155;
  const half = {
    configured: true,
    payments: async () => (cents(rLeft) ? [{ id: "50", date: "2026-11-12", amount: -255, left: rLeft, description: bankText }] : []),
    pick: async (kind, id, q) => [
      { id: "701", date: "2026-05-01", label: "Purchase Order ORD-1", status: "Betaald", amount: 100 },
      { id: "702", date: "2026-05-02", label: "Purchase Order ORD-2", status: "Nog niet betaald", amount: 155 }
    ].filter((r) => r.label === q),
    book: async (id, what) => { resumed.push(what.expenseId); rLeft += 155; return { ok: false, body: "" }; }
  };
  const r = await runLinking({ deps: { rompslomp, web: half, airtable }, dry: false });
  assert.equal(r.linked.length, 1);
  assert.deepEqual(resumed, ["702"]);

  // Half-way, but not by the first purchases: left alone.
  rLeft = -100;
  resumed.length = 0;
  const odd = await runLinking({ deps: { rompslomp, web: half, airtable }, dry: false });
  assert.equal(odd.linked.length, 0);
  assert.deepEqual(resumed, []);
  assert.match(odd.failed[0].reason, /not the first purchases/);
});

test("a run is kept in Supabase as it goes, and its list comes back as Excel", async () => {
  const { mountRompslompLinking } = await import("../admin/adminRompslompLinking.js");
  const rows = [];
  const db = {
    configured: true,
    insert: async (table, [row]) => { rows.push({ id: rows.length + 1, ...row, status: "running" }); return [rows.at(-1)]; },
    patch: async (path, fields) => { const id = Number(path.match(/id=eq\.(\d+)/)?.[1]); for (const r of rows) if (!id || r.id === id) Object.assign(r, fields); return []; },
    get: async (path) => rows.filter((r) => !/id=eq\./.test(path) || r.id === Number(path.match(/id=eq\.(\d+)/)[1]))
  };
  const routes = {};
  const router = { get: (p, ...h) => { for (const k of [].concat(p)) routes[`GET ${k}`] = h.at(-1); }, post: (p, ...h) => { routes[`POST ${p}`] = h.at(-1); } };
  const pages = {
    "/payments?selection=unbooked": { payments: [pay(25, -110, "Naam: KicksbyMattie B.V.Omschrijving: ORD-029187IBAN: NL21"), pay(26, -110, "Naam: Someone ElseOmschrijving: ORD-030090IBAN: NL21")] },
    "/sales_invoices?selection=all": { sales_invoices: [] },
    "/expenses?selection=all": { expenses: [expense(12, "Purchase Order ORD-029187", 110, "KicksbyMattie B.V."), expense(13, "Purchase Order ORD-030090", 110, "KicksbyMattie B.V.")] },
    "/expenses?selection=unpaid": { expenses: [{ id: 12 }, { id: 13 }] },
    "/payments?selection=all": { payments: [] }
  };
  const rompslomp = { read: async (path) => (path.includes("page=1&") ? pages[path.split("&page=")[0]] : { payments: [], expenses: [], sales_invoices: [] }) };
  const linking = mountRompslompLinking(router, { deps: { rompslomp, web: null, airtable: null }, db, internalSecret: "s" });
  await new Promise((r) => setTimeout(r, 0));
  const job = linking.start({ dry: true, by: "test" });
  await job.promise;
  assert.equal(rows[0].status, "done");
  assert.equal(rows[0].linked_count, 1);
  assert.equal(rows[0].review_count, 1);
  assert.match(rows[0].review[0].reason, /name/);
  let sent = null;
  await routes["GET /api/admin/rompslomp-linking/last.xlsx"]({ query: { id: "1" } }, { setHeader() {}, send: (b) => { sent = b; }, status() { return this; }, json(x) { sent = x; } });
  assert.ok(Buffer.isBuffer(sent) && sent.length > 500);
});

test("a bulk payment up to € 25 short is linked with the rest as a payment difference; more is Dario's", () => {
  const docs = indexDocuments({
    invoices: [],
    expenses: [expense(1, "Purchase Order ORD-1", 100, "Zhuoyi"), expense(2, "Purchase Order ORD-2", 150, "Zhuoyi")],
    unpaidExpenseIds: new Set([1, 2])
  });
  const units = [{ unit: "CS-1", orderId: "ORD-1", price: 100 }, { unit: "CS-2", orderId: "ORD-2", price: 150 }];
  const bank = (id, amount, code) => pay(id, amount, `Naam: DongyiOmschrijving: ${code}IBAN: DK22`);
  const plan = (amount) => planLinks({ payments: [bank(1, amount, "MO20261910")], docs, lookups: { paymentCode: new Map([["MO20261910", units]]) } });
  const short = plan(-235);
  assert.equal(short.link[0].rule, "bank_payment_note_bulk");
  assert.equal(short.link[0].target.difference, 15);
  assert.match(plan(-220).review[0].reason, /add up to € 250.00, the payment is € 220.00/);
  assert.match(plan(-260).review[0].reason, /add up to € 250.00, the payment is € 260.00/);
});

test("no invoice number: a month left out is found back, a known customer goes on the list, the rest is left alone", () => {
  const docs = indexDocuments({
    invoices: [invoice(1, "KC202610-2218", 95, "ALC SELECT STORE SL"), invoice(2, "KC202610-2300", 2000, "APLUG.PL"), invoice(3, "KC202611-2400", 1500, "APLUG.PL Sp. z o.o."), invoice(4, "KC202610-2301", 15, "Lorenzo galiazzo")],
    expenses: [],
    unpaidExpenseIds: new Set()
  });
  const plan = planLinks({
    payments: [
      pay(1, 95, "Naam: ALC SELECT STORE SLOmschrijving: Factuur KC2026 2218IBAN: ES57"),
      pay(2, 4000, "Naam: APLUG.PL SPOLKA Z OGRANICZONA ODPOWIEDZIALNOSCIAOmschrijving: PRE-PAYMENT OCTOBERINVOICEIBAN: PL22"),
      pay(3, 160, "Naam: Lorenzo EspositoOmschrijving: RegaloIBAN: LT")
    ],
    docs
  });
  assert.equal(plan.link[0].target.number, "KC202610-2218");
  assert.match(plan.review[0].reason, /No invoice number\. APLUG\.PL.* has 2 open invoices \(€ 3500\.00\)/);
  assert.equal(plan.review.length, 1);
  assert.equal(plan.skipped["incoming without a reference"], 1);
});

test("partner pairs on one External Sale: one open expense per pair, the same prices, nothing left over", () => {
  const docs = indexDocuments({
    invoices: [],
    expenses: [
      expense(1, "Purchase Order EXTD-000144", 60, "Zhuoyi"), expense(2, "Purchase Order EXTD-000144", 60, "Zhuoyi"),
      expense(3, "Purchase Order EXTD-000150", 60, "Zhuoyi"),
      expense(4, "Purchase Order EXTD-000160", 60, "Zhuoyi"), expense(5, "Purchase Order EXTD-000160", 60, "Zhuoyi"), expense(6, "Purchase Order EXTD-000160", 60, "Zhuoyi")
    ],
    unpaidExpenseIds: new Set([1, 2, 3, 4, 5, 6])
  });
  const p = (id, amount, code) => pay(id, amount, `Naam: DongyiOmschrijving: ${code}IBAN: DK22`);
  const units = (...list) => list.map(([orderId, price], i) => ({ unit: `PCS-${i}`, orderId, price }));
  const plan = planLinks({
    payments: [p(1, -120, "MO20261411"), p(2, -120, "MO20261412"), p(3, -120, "MO20261413")],
    allPayments: [],
    docs,
    lookups: { paymentCode: new Map([
      ["MO20261411", units(["EXTD-000144", 60], ["EXTD-000144", 60])],
      ["MO20261412", units(["EXTD-000150", 60], ["EXTD-000150", 60])],
      ["MO20261413", units(["EXTD-000160", 60], ["EXTD-000160", 60])]
    ]) }
  });
  assert.deepEqual(plan.link.map((r) => r.payment_id), [1]);
  assert.deepEqual(plan.link[0].target.items.map((t) => t.id).sort(), [1, 2]);
  const why = new Map(plan.review.map((r) => [r.payment_id, r.reason]));
  assert.match(why.get(2), /2 units on EXTD-000150 .*open expenses are € 60.00$/);
  assert.match(why.get(3), /2 units on EXTD-000160 .*€ 60.00 \/ 60.00 \/ 60.00/);
});

test("twin expenses on the web: each pair takes its own row", () => {
  const row = (id) => ({ id, label: "Purchase Order EXTD-000144", date: "2026-11-03", status: "Nog niet betaald", amount: 60 });
  const item = { amount: -60, target: { kind: "expense", number: "Purchase Order EXTD-000144", date: "2026-11-03" } };
  const rows = [row("a"), row("b")];
  assert.match(choosePick(rows, item).error, /2 rows/);
  const taken = new Set();
  const first = choosePick(rows, item, { twins: 2, taken }).pick.id;
  taken.add(first);
  const second = choosePick(rows, item, { twins: 2, taken }).pick.id;
  assert.notEqual(first, second);
  assert.match(choosePick(rows, item, { twins: 3 }).error, /2 rows/);
});

test("a bulk payment stopped half-way is planned again with its paid purchases first", () => {
  const docs = indexDocuments({
    invoices: [],
    expenses: [expense(1, "Purchase Order ORD-1", 100, "Zhuoyi"), expense(2, "Purchase Order ORD-2", 155, "Zhuoyi")],
    unpaidExpenseIds: new Set([1])
  });
  const p = (id, code) => pay(id, -255, `Naam: DongyiOmschrijving: ${code}IBAN: DK22`);
  const units = [{ unit: "PCS-1", orderId: "ORD-1", price: 100 }, { unit: "PCS-2", orderId: "ORD-2", price: 155 }];
  const plan = planLinks({ payments: [p(1, "MO20261111")], allPayments: [], docs, lookups: { paymentCode: new Map([["MO20261111", units]]) } });
  assert.deepEqual(plan.link[0].target.items.map((t) => [t.id, Boolean(t.paid)]), [[2, true], [1, false]]);
  const allPaid = planLinks({ payments: [p(1, "MO20261111")], allPayments: [], docs: { ...docs, unpaidExpenseIds: new Set() }, lookups: { paymentCode: new Map([["MO20261111", units]]) } });
  assert.match(allPaid.review[0].reason, /every purchase is already paid/);
  const single = planLinks({ payments: [pay(2, -155, "Naam: DongyiOmschrijving: MO20261112IBAN: DK22")], allPayments: [], docs, lookups: { paymentCode: new Map([["MO20261112", [units[1]]]]) } });
  assert.match(single.review[0].reason, /already paid/);
});

test("an ING batch (Payment Export) is booked over the purchases of every seller in it, to the cent", () => {
  assert.equal(batchIdIn("Batch ID: KCP-20261202093824Totaal 11 postenValutadatum: 02-12-2026"), "KCP-20261202093824");
  const docs = indexDocuments({
    invoices: [],
    expenses: [expense(1, "Purchase Order ORD-1", 100, "Anna"), expense(2, "Purchase Order MWTB-000002", 150, "Bob BV")],
    unpaidExpenseIds: new Set([1, 2])
  });
  const units = [{ unit: "CS-1", orderId: "ORD-1", price: 100 }, { unit: "OUT-2", orderId: "MWTB-000002", price: 150 }];
  const plan = (amount) => planLinks({
    payments: [pay(1, amount, "Batch ID: KCP-20261202093824Totaal 2 postenValutadatum: 02-12-2026")],
    docs,
    lookups: { paymentCode: new Map([["KCP-20261202093824", units]]) }
  });
  const ok = plan(-250);
  assert.equal(ok.link.length, 1);
  assert.equal(ok.link[0].rule, "bank_payment_note_bulk");
  assert.equal(ok.link[0].target.items.length, 2);
  assert.equal(ok.link[0].target.contact, "2 sellers");
  // A batch is ours: no slack for a short payment.
  assert.equal(plan(-245).link.length, 0);
  assert.match(plan(-245).review[0].reason, /KCP-20261202093824/);
});

test("pairs on one deal with other prices: each takes the row of its own price", () => {
  const row = (id, amount, status = "Nog niet betaald") => ({ id, label: "Purchase Order EXTD-000200", date: "2026-12-07", status, amount });
  const item = (total) => ({ amount: -total, target: { kind: "expense", number: "Purchase Order EXTD-000200", date: "2026-12-07" } });
  const rows = [row("a", 50), row("b", 50), row("c", 70)];
  assert.equal(choosePick(rows, item(70)).pick.id, "c");
  assert.match(choosePick(rows, item(50)).error, /2 rows/);
  assert.match(choosePick(rows, item(60)).error, /3 rows/);
  assert.match(choosePick([row("a", 50), row("c", 70, "Betaald")], item(70)).error, /Betaald/);
});

test("the same name matches even when every word in it is generic", () => {
  assert.equal(namesMatch("JM-Resell", "JM-Resell"), true);
  assert.equal(namesMatch("JM-Resell", "BK-Resell"), false);
});

test("a Mollie account line without a reference goes on the list; on ING it is only counted", () => {
  const d = "Naam: ZECHENG LIANGOmschrijving: bank-transferIBAN: LU244080000054411167";
  const plan = planLinks({ payments: [pay(1, -2991.63, d, MOLLIE_PATH), pay(2, -2991.63, d)], allPayments: [], docs: indexDocuments({ invoices: [], expenses: [], unpaidExpenseIds: new Set() }), lookups: {} });
  assert.deepEqual(plan.review.map((r) => r.payment_id), [1]);
  assert.equal(plan.skipped["outgoing without a reference"], 1);
});

test("journals: gone from the list is booked, and one kind that keeps failing does not stop the others", async () => {
  const loans = [1, 2, 3, 4, 5, 6].map((i) => pay(i, -i, `Mollie payout 19561756.2612.0${i}: aflossing Mollie Capital`, KRUISPOSTEN_PATH));
  const costs = pay(9, -0.31, "Mollie payout 19561756.2612.08: kosten", KRUISPOSTEN_PATH);
  const from = pay(10, -1418, "Naam: Payout by Kickz CaviarOmschrijving: Mollie to INGIBAN: NL21INGB0109644271", MOLLIE_PATH);
  const to = pay(11, 1418, "Naam: Payout by Kickz Caviar B.V.Omschrijving: Mollie to INGIBAN: NL05MLLE0817906495");
  const open = [...loans, costs, from, to];
  const pages = { "/payments?selection=unbooked": { payments: open }, "/payments?selection=all": { payments: open } };
  const rompslomp = { read: async (path) => (path.includes("page=1&") ? pages[path.split("&page=")[0]] : null) || { payments: [], expenses: [], sales_invoices: [] } };
  const booked = new Set();
  const web = {
    configured: true,
    payments: async () => open.filter((p) => !booked.has(String(p.id))).map((p) => ({ id: String(p.id), date: "2026-11-12", amount: Number(p.amount), left: Number(p.amount), description: p.description })),
    bookToAccount: async (id, { toName }) => {
      if (toName === "Lening Mollie Capital") return { ok: false, body: "Rekening mag niet" };
      booked.add(id);
      return { ok: true, body: "window.reloadPage()" };
    }
  };
  const out = await runLinking({ deps: { rompslomp, web }, dry: false });
  assert.deepEqual(out.linked.map((r) => r.payment_id).sort((a, b) => a - b), [9, 10, 11]);
  assert.equal(out.failed.length, 6);
  assert.match(out.failed[0].reason, /Rekening mag niet/);
  assert.match(out.failed[5].reason, /5 payments of this kind/);
});

test("a form Rompslomp opens again tells what is wrong", () => {
  const html = '<h1>Nieuwe boeking</h1><form><select><option>Bank</option></select><div class="help-inline error">Datum ligt in een afgesloten periode</div></form>';
  assert.equal(formErrors(`window.modal.open({"body":${JSON.stringify(html)},"name":"x"})`), "Datum ligt in een afgesloten periode");
});

test("a journal balances: a loan goes the bank's way, costs the other way", async () => {
  const FORM = `<form action="/ondernemingen/x/boekingen?payment_id=5"><input name="transfer[date]" value="08/12/2026">
    <select name="transfer[transfer_lines_attributes][0][account_id]"><option selected="selected" value="1">Activa • Liquide middelen • Kruisposten</option>
    <option value="2">Passiva • Kortlopende schulden • Lening Mollie Capital</option><option value="3">Kosten • Rente lasten</option></select>
    <input name="transfer[transfer_lines_attributes][0][amount]" value="489.69"></form>`;
  let posted;
  const reply = (body, status = 200, location = "") => ({ status, headers: { get: (h) => (h === "location" ? location : null), getSetCookie: () => [] }, text: async () => body });
  const fetchImpl = async (url, { method, body }) => {
    if (url.endsWith("/login")) return method === "POST" ? reply("", 303, "/ondernemingen") : reply('<input name="authenticity_token" value="t">');
    if (method === "POST") { posted = new URLSearchParams(body); return reply("window.reloadPage()"); }
    return url.includes("new_from_payment") ? reply(FORM) : reply('<meta name="csrf-token" content="c">');
  };
  const web = createRompslompWeb({ email: "a", password: "b", fetchImpl });
  const signs = async (toName, negative) => {
    await web.bookToAccount("5", { toName, description: "x", negative });
    return [0, 1].map((i) => (posted.getAll(`transfer[transfer_lines_attributes][${i}][is_negative]`).includes("true") ? "-" : "+")).join("");
  };
  assert.equal(await signs("Lening Mollie Capital", true), "--"); // repaid
  assert.equal(await signs("Lening Mollie Capital", false), "++"); // the € 20.000 coming in
  assert.equal(await signs("Rente lasten", true), "-+");
});

test("a batch unit is looked up by its Ticket Number, also after the pair was sold again", async () => {
  const unit = (id, fields) => ({ id, fields: { "Payment Note": "375 (KCP-20261216211715)", "Final Purchase Price": 125, ...fields } });
  const airtable = {
    select: async (table) => ({
      records: table === "Inventory Units"
        ? [
            unit("u1", { "Item ID": "CS-008593", "Ticket Number": "ORD-030764", "Unfulfilled Orders Log": ["recNew"] }),
            unit("u2", { "Item ID": "PCS-005903", "Ticket Number": "IST-000075", "Unfulfilled Orders Log": ["recPartner"] }),
            unit("u3", { "Item ID": "OUT-1", "Member WTB ID": ["MWTB-000570"] })
          ]
        : [{ id: "recNew", fields: { "Order ID": "ORD-033591" } }, { id: "recPartner", fields: { "Order ID": "ORD-010029" } }]
    })
  };
  const { paymentCode } = await loadLookups({ airtable, payments: [pay(1, -375, "Batch ID: KCP-20261216211715Totaal 3 posten")] });
  assert.deepEqual(paymentCode.get("KCP-20261216211715").map((u) => u.orderId), ["ORD-030764", "ORD-010029", "MWTB-000570"]);
});

test("a GOAT card payment goes to the one open GOAT purchase of its amount around that day", () => {
  const goat = (id, order, total, date, contact = "GOAT B.V.", note = "") => {
    const e = expense(id, `Purchase Order ${order}`, total, contact, date);
    e.invoice_lines[0].extended_description = note;
    return e;
  };
  const expenses = [
    goat(1, "ORD-1", 394.48, "2026-12-21"),
    goat(2, "ORD-2", 114, "2026-12-10"), // too long before the payment
    goat(3, "ORD-3", 114, "2026-12-19", "RM SNEAKER TRADE SRL"),
    goat(4, "ORD-4", 137.01, "2026-12-23"), // two payments of this amount
    goat(5, "ORD-5", 90, "2026-12-20"),
    goat(6, "ORD-6", 90, "2026-12-21"), // two purchases of this amount
    goat(7, "ORD-7", 157.66, "2026-12-20", "StockX Marketplace NL B.V.", "New Balance 2002R - 43\n\n 571462897"),
    goat(8, "ORD-8", 96.46, "2026-12-20", "StockX Marketplace NL B.V.", "Nike Air Max Plus - 41\n\n 03-3CBSCM9QPN\n\n BTW Verlegd"),
    goat(9, "ORD-9", 55, "2026-12-21") // already paid
  ];
  const docs = indexDocuments({ expenses, unpaidExpenseIds: new Set([1, 2, 3, 4, 5, 6, 7, 8]) });
  const ing = (id, amount, date) => pay(id, amount, `G* GOAT6615668${id} G* GOAT6615668${id} LOS ANGELES USAKaartnr: 5238 53** **** 6265Datum: 27-12-2026 Tijd: 16:47`, ING_PATH, `${date}T00:00:00.000+01:00`);
  const mollie = (id, amount, date) => pay(id, amount, "Naam: G* GOAT810#62366Omschrijving: G* GOAT810#62366IBAN: IHEDOM0GGBBEYU8Kenmerk: batr_x", MOLLIE_PATH, `${date}T00:00:00.000+01:00`);
  const payments = [
    mollie(1, -394.48, "2026-12-22"), mollie(2, -114, "2026-12-19"), ing(3, -137.01, "2026-12-24"), ing(4, -137.01, "2026-12-26"),
    ing(5, -90, "2026-12-22"), ing(6, -157.66, "2026-12-21"), ing(7, -96.46, "2026-12-21"), ing(8, 181.8, "2026-12-22"), ing(9, -55, "2026-12-22")
  ];
  const plan = planLinks({ payments, allPayments: payments, docs });
  assert.deepEqual(plan.link.map((l) => [l.payment_id, l.rule, l.target.id, l.target.number]), [[1, "goat_card", 1, "Purchase Order ORD-1"], [6, "goat_card", 7, "Purchase Order ORD-7"]]);
  assert.deepEqual(plan.review.map((r) => r.payment_id).sort(), [2, 3, 4, 5, 8]);
});

test("a runner's GOAT purchase is found by its time, and set to what the bank charged", () => {
  const goat = (id, order, total, date) => {
    const e = expense(id, `Purchase Order ${order}`, total, "StockX Marketplace NL B.V.", date);
    e.invoice_lines[0].extended_description = "Pair - 44\n\n 616996541";
    return e;
  };
  // 14:55 UTC is 08:55 in Chicago; in summer an hour less apart.
  assert.equal(new Date(cardTime("Datum: 21-12-2026 Tijd: 08:59")).toISOString(), "2026-12-21T14:59:00.000Z");
  assert.equal(new Date(cardTime("Datum: 21-07-2026 Tijd: 08:59")).toISOString(), "2026-07-21T13:59:00.000Z");
  assert.equal(cardTime("Naam: G* GOAT810#62366"), null);

  const expenses = [goat(1, "ORD-1", 122.47, "2026-12-21"), goat(2, "ORD-2", 135.78, "2026-12-26"), expense(3, "Purchase Order ORD-3", 137.01, "GOAT B.V.", "2026-12-23"), goat(4, "ORD-4", 90, "2026-12-21")];
  const docs = indexDocuments({ expenses, unpaidExpenseIds: new Set([1, 2, 3, 4]) });
  const card = (id, amount, date, day, time) => pay(id, amount, `G* GOAT5411067${id} G* GOAT5411067${id} LOS ANGELES USAKaartnr: 5238 53** **** 6265Datum: ${day}-12-2026 Tijd: ${time}Transactie: x`, ING_PATH, `${date}T00:00:00.000+01:00`);
  const payments = [card(1, -122.87, "2026-12-22", 21, "08:59"), card(2, -137.01, "2026-12-26", 25, "20:31"), card(3, -137.01, "2026-12-24", 23, "17:26"), card(4, -90, "2026-12-22", 21, "20:00")];
  const goatOrders = [{ orderId: "ORD-1", at: Date.parse("2026-12-21T14:55:00Z"), price: 122.47 }, { orderId: "ORD-2", at: Date.parse("2026-12-26T02:27:00Z"), price: 135.78 }, { orderId: "ORD-4", at: Date.parse("2026-12-21T09:00:00Z"), price: 90 }];
  const plan = planLinks({ payments, allPayments: payments, docs, lookups: { goatOrders } });
  assert.deepEqual(plan.link.map((l) => [l.payment_id, l.target.id, l.adjust]), [[1, 1, { from: 122.47, to: 122.87 }], [2, 2, { from: 135.78, to: 137.01 }], [3, 3, undefined]]);
  assert.equal(plan.review.length, 0); // 4: the same amount, paid hours after that purchase
});

test("an accepted GOAT offer: the purchase is set to what was charged, then linked; a check only changes nothing", async () => {
  const bankText = "G* GOAT54110674 G* GOAT54110674 LOS ANGELES USAKaartnr: 5238 53** **** 6265Datum: 21-12-2026 Tijd: 08:59Transactie: x";
  const e = expense(1, "Purchase Order ORD-1", 122.47, "StockX Marketplace NL B.V.", "2026-12-21");
  Object.assign(e.invoice_lines[0], { id: 9, price_per_unit: "122.47", quantity: "1.0", vat_rate: "0.0", extended_description: "Pair - 44\n\n 616996541" });
  const pages = {
    "/payments?selection=unbooked": { payments: [pay(1, -122.87, bankText, ING_PATH, "2026-12-22T00:00:00.000+01:00")] },
    "/expenses?selection=all": { expenses: [e] }, "/expenses?selection=unpaid": { expenses: [{ id: 1 }] }
  };
  const changed = [];
  const rompslomp = {
    read: async (path) => (path.includes("page=1&") && pages[path.split("&page=")[0]]) || {},
    getExpense: async () => structuredClone(e),
    updateExpense: async (id, body) => { changed.push([id, body.expense.invoice_lines]); Object.assign(e.invoice_lines[0], { price_per_unit: "122.87", price_without_vat: "122.87" }); return e; }
  };
  const airtable = { select: async () => ({ records: [{ id: "r", fields: { "Order ID": "ORD-1", "GOAT Purchased At": "2026-12-21T14:55:45.000Z", "GOAT Final Price": 122.47 } }] }) };
  const booked = [];
  const web = {
    configured: true,
    payments: async () => [{ id: "50", date: "2026-12-22", amount: -122.87, left: -122.87, description: bankText }],
    pick: async () => [{ id: "701", date: "2026-12-21", label: "Purchase Order ORD-1", status: "Nog niet betaald", amount: Number(e.invoice_lines[0].price_per_unit) }],
    book: async (id, what) => { booked.push(what.expenseId); return { ok: true, body: "window.nextMutation()" }; }
  };
  const check = await runLinking({ deps: { rompslomp, web, airtable }, dry: true, verify: true });
  assert.deepEqual([check.linked.length, changed.length, booked.length], [1, 0, 0]);
  const real = await runLinking({ deps: { rompslomp, web, airtable }, dry: false });
  assert.deepEqual(real.failed, []);
  assert.deepEqual(changed, [[1, [{ id: 9, price_per_unit: "122.87" }]]]);
  assert.deepEqual(booked, ["701"]);
});

test("a GOAT refund goes to the credit of the purchase its charge paid, or hands the order over", async () => {
  const goat = (id, order, total, date) => expense(id, `Purchase Order ${order}`, total, "GOAT B.V.", date);
  const expenses = [
    goat(1, "ORD-1", 177.16, "2026-12-01"), expense(2, "Credit Purchase Order ORD-1", -177.16, "GOAT B.V.", "2026-12-16"),
    goat(3, "ORD-3", 181.8, "2026-12-07"), // refunded, never cancelled with us
    goat(4, "ORD-4", 175.59, "2026-12-07"), // a part back
    goat(5, "ORD-5", 99, "2026-12-07"), goat(6, "ORD-5", 105, "2026-12-15") // bought again since
  ];
  const docs = indexDocuments({ expenses, unpaidExpenseIds: new Set() });
  const card = (id, code, amount, date) => pay(id, amount, `G* GOAT${code} G* GOAT${code} LOS ANGELES USAKaartnr: 5238 53** **** 6265Datum: 01-12-2026 Tijd: 08:59`, ING_PATH, `${date}T00:00:00.000+01:00`);
  const refunds = [card(11, 100, 177.16, "2026-12-21"), card(13, 300, 181.8, "2026-12-28"), card(14, 400, 15.92, "2026-12-28"), card(15, 500, 99, "2026-12-28"), card(16, 600, 112.72, "2026-12-12")];
  const charges = [card(1, 100, -177.16, "2026-12-02"), card(3, 300, -181.8, "2026-12-08"), card(4, 400, -175.59, "2026-12-08"), card(5, 500, -99, "2026-12-08"), card(6, 600, -112.72, "2026-12-11")];
  const plan = planLinks({ payments: refunds, allPayments: [...charges, ...refunds], docs });

  assert.deepEqual(plan.link.map((l) => [l.payment_id, l.rule, l.target.id]), [[11, "goat_refund", 2]]);
  assert.deepEqual(plan.review.map((r) => r.payment_id), [13, 14, 15, 16]);
  assert.deepEqual(plan.refunds, [{ orderId: "ORD-3", amount: 181.8, paid_at: "2026-12-28", code: "GOAT300" }]);
});

test("a refunded order is marked only while it waits for its GOAT pair", async () => {
  const orders = {
    "ORD-1": { "Fulfillment Status": "Allocated" },
    "ORD-2": { "Fulfillment Status": "Store Fulfilled" },
    "ORD-3": { "Fulfillment Status": "Allocated", "Purchase Marketplace": "StockX", "StockX Order Number": "03-X" },
    "ORD-4": { "Fulfillment Status": "Allocated", "Purchase Marketplace": "GOAT", "Purchase Status": "REFUNDED" }
  };
  const written = [];
  const airtable = {
    select: async (_table, { formula }) => { const id = formula.match(/ORD-\d+/)[0]; return { records: [{ id: `rec${id}`, fields: orders[id] }] }; },
    update: async (_table, id, fields) => { written.push([id, fields["Purchase Marketplace"], fields["Purchase Status"]]); }
  };
  const refunds = Object.keys(orders).map((orderId) => ({ orderId, amount: 100, paid_at: "2026-12-28", code: "GOAT1" }));
  assert.deepEqual(await markRefunded({ airtable, refunds }), ["ORD-1"]);
  assert.deepEqual(written, [["recORD-1", "GOAT", "REFUNDED"]]);
});

test("a GOAT refund is only booked once the GOAT cancel flow is live", async () => {
  const card = (id, amount, date) => pay(id, amount, "G* GOAT100 G* GOAT100 LOS ANGELES USA", ING_PATH, `${date}T00:00:00.000+01:00`);
  const refund = card(2, 177.16, "2026-12-21");
  const pages = {
    "/payments?selection=unbooked": { payments: [refund] },
    "/payments?selection=all": { payments: [refund, card(1, -177.16, "2026-12-02")] },
    "/expenses?selection=all": { expenses: [expense(1, "Purchase Order ORD-1", 177.16, "GOAT B.V.", "2026-12-01"), expense(2, "Credit Purchase Order ORD-1", -177.16, "GOAT B.V.", "2026-12-16")] }
  };
  const booked = [];
  const web = {
    configured: true,
    payments: async () => [{ id: "50", date: "2026-12-21", amount: 177.16, left: 177.16, description: refund.description }],
    pick: async () => [{ id: "701", date: "2026-12-16", label: "Credit Purchase Order ORD-1", status: "Nog niet betaald", amount: -177.16 }],
    book: async (_id, what) => { booked.push(what.expenseId); return { ok: true, body: "window.nextMutation()" }; }
  };
  const rompslomp = { read: async (path) => (path.includes("page=1&") && pages[path.split("&page=")[0]]) || {} };
  const preview = await runLinking({ deps: { rompslomp, web }, dry: false });
  assert.deepEqual([preview.linked.length, booked.length, /^Preview: /.test(preview.review[0].reason)], [0, 0, true]);
  const live = await runLinking({ deps: { rompslomp, web, goatRefunds: true }, dry: false });
  assert.deepEqual([live.failed, booked], [[], ["701"]]);
});
