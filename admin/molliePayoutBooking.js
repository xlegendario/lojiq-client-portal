// admin/molliePayoutBooking.js
//
// Mollie payouts (settlements) booked in Rompslomp, the way Woovin payouts
// are (04-12-2026). One payout is one bank line, on ING or on the Mollie
// Business Account, with less on it than the invoices it pays:
//
//   bank line = payments − Mollie Capital repayment − Mollie's costs
//
// For each payout whose bank line is still unbooked, Kruisposten payments are
// written, all tagged "Mollie payout <reference>:"
//
//   + open amount   one per invoice the payout's payments pay    → the invoice
//   − costs         "kosten"                                     → Mollie fees
//   − principal     "aflossing Mollie Capital"                   → Lening Mollie Capital
//   − interest      "rente Mollie Capital"                       → Rente lasten
//
// They add up to the bank line to the cent, and the linking books the bank
// line to Kruisposten, so every invoice is paid in full and Kruisposten ends
// at zero. Nothing is written for a payout that is not explained to the cent:
// a payment without an invoice, an invoice not open for exactly its share,
// a sum that does not come out. Those go on Dario's list.
//
// The loan (Mollie Capital 60516033, 05-11-2026): € 20.000 borrowed, € 2.595
// fee, € 22.595 repaid through 25% of every payout. Each repayment is split in
// that ratio, over the running total, so the interest comes to € 2.595.00
// exactly and falls in the year it is repaid (Dario, 04-12-2026).

const text = (v) => (v == null ? "" : String(v)).trim();
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const cents = (n) => Math.round(Number(n) * 100);

export const MOLLIE_CAPITAL = { reference: "60516033", principal: 20000, fee: 2595, start: "2026-11-05" };
// Rompslomp accounts by their own name; the web journal form shows them
// with their parents ("Passiva • … • Lening Mollie Capital").
export const ACCOUNT_NAMES = { kosten: "Mollie fees", aflossing: "Lening Mollie Capital", rente: "Rente lasten" };
// The first payout not booked by hand (Dario, 04-12-2026: everything since
// 18-08 is still open).
export const PAYOUTS_FROM = "2026-08-01";

export const payoutTag = (reference) => `Mollie payout ${text(reference)}:`;
// "REF T19561756.2612.02" on the bank line, "19561756.2612.02" at Mollie.
export const settlementRefIn = (description) => text(description).match(/REF\s*T?(\d{6,}\.\d{4}\.\d{2})/)?.[1] || "";

/** Payments, Capital repayment and costs of one settlement, from its periods. */
export function settlementParts(settlement) {
  let payments = 0;
  let repayment = 0;
  let costs = 0;
  for (const year of Object.values(settlement?.periods || {})) {
    for (const month of Object.values(year || {})) {
      for (const row of month?.revenue || []) {
        const value = Number(row?.amountGross?.value ?? row?.amountNet?.value ?? 0) || 0;
        if (/capital/i.test(text(row?.description))) repayment += value;
        else payments += value;
      }
      for (const row of month?.costs || []) costs += Number(row?.amountGross?.value ?? row?.amountNet?.value ?? 0) || 0;
    }
  }
  return {
    id: text(settlement?.id),
    reference: text(settlement?.reference),
    date: text(settlement?.settledAt || settlement?.createdAt).slice(0, 10),
    net: round2(settlement?.amount?.value),
    payments: round2(payments),
    // Positive: what went to the loan.
    repayment: round2(-repayment),
    costs: round2(costs)
  };
}

/**
 * Interest in a repayment: the share of the fee over the running total, so
 * rounding never adds up to more or less than the fee.
 * repaidBefore: what all earlier payouts repaid.
 */
export function splitRepayment(amount, repaidBefore, loan = MOLLIE_CAPITAL) {
  const total = loan.principal + loan.fee;
  if (cents(repaidBefore + amount) > cents(total)) return { error: `repays € ${round2(repaidBefore + amount).toFixed(2)} in all, more than the € ${total.toFixed(2)} of Mollie Capital ${loan.reference}` };
  const share = (x) => round2((x * loan.fee) / total);
  const interest = round2(share(repaidBefore + amount) - share(repaidBefore));
  return { principal: round2(amount - interest), interest };
}

/**
 * The invoices one Mollie payment pays: those of its batch, else an invoice
 * number or order id in its own description.
 * row: a payment from createMolliePayoutsStore().get(); docs: indexDocuments().
 */
function invoicesOfPayment(row, docs) {
  const numbers = [];
  if (row.batch) {
    for (const line of row.lines || []) {
      const own = text(line.invoice).split(",").map(text).filter(Boolean);
      if (own.length) { numbers.push(...own); continue; }
      // A want-to-buy or order without its number on the record: its invoice
      // carries the order id as description.
      const byOrder = docs.byOrder.get(text(line.what)) || [];
      if (byOrder.length !== 1) return { error: `${row.batch}: ${line.what} has ${byOrder.length ? `${byOrder.length} invoices` : "no invoice"}` };
      numbers.push(text(byOrder[0].invoice_number));
    }
    if (!numbers.length) return { error: `${row.batch} has nothing on it` };
    return { numbers };
  }
  const d = text(row.description);
  const own = d.match(/KC\d{6}-\d+/g) || [];
  if (own.length) return { numbers: own };
  const order = d.match(/\b(?:ORD|POFF|EXTD|MWTB|EORD)-\d+\b/)?.[0];
  const byOrder = order ? docs.byOrder.get(order) || [] : [];
  if (byOrder.length === 1) return { numbers: [text(byOrder[0].invoice_number)] };
  return { error: `payment ${row.payment_id} (${d || "no description"}) belongs to no batch` };
}

/**
 * The Kruisposten payments for one payout, or why there are none.
 * parts: settlementParts(); payments: get(id).payments; docs: indexDocuments();
 * repaidBefore: Capital repaid by earlier payouts; claimed: invoice numbers
 * other payouts of this run already take.
 */
export function planPayout({ parts, payments, docs, repaidBefore = 0, claimed = new Set(), loan = MOLLIE_CAPITAL }) {
  const tag = payoutTag(parts.reference);
  const fail = (error) => ({ tag, error: `Mollie payout ${parts.reference}: ${error}` });

  const sum = round2(payments.reduce((s, p) => s + Number(p.amount || 0), 0));
  if (cents(sum) !== cents(parts.payments)) return fail(`its payments add up to € ${sum.toFixed(2)}, Mollie says € ${parts.payments.toFixed(2)} (a refund or chargeback in it?)`);

  const lines = [];
  const seen = new Set();
  for (const row of payments) {
    const found = invoicesOfPayment(row, docs);
    if (found.error) return fail(found.error);
    let paid = 0;
    const mine = [];
    for (const number of [...new Set(found.numbers)]) {
      const inv = docs.byNumber.get(number);
      if (!inv) return fail(`${number} not found in Rompslomp`);
      if (seen.has(number) || claimed.has(number)) return fail(`${number} is paid twice`);
      seen.add(number);
      const open = round2(inv.open_amount ?? 0);
      if (cents(open) <= 0) return fail(`${number} is already paid`);
      paid = round2(paid + open);
      mine.push({ amount: open, description: `${tag} ${number} (${row.batch || row.payment_id})`, invoice: number });
    }
    if (cents(paid) !== cents(row.amount)) return fail(`${row.batch || row.payment_id} paid € ${round2(row.amount).toFixed(2)}, its invoices ${mine.map((m) => m.invoice).join(", ")} are open for € ${paid.toFixed(2)}`);
    lines.push(...mine);
  }

  // What Mollie kept: costs, and the loan.
  const costs = round2(parts.payments - parts.repayment - parts.net);
  if (Math.abs(costs - parts.costs) > 0.02) return fail(`costs come to € ${costs.toFixed(2)}, Mollie lists € ${parts.costs.toFixed(2)}`);
  if (cents(costs)) lines.push({ amount: -costs, description: `${tag} kosten`, account: ACCOUNT_NAMES.kosten });
  let split = null;
  if (cents(parts.repayment)) {
    if (parts.date && parts.date < loan.start) return fail(`repays Mollie Capital before the loan started (${loan.start})`);
    split = splitRepayment(parts.repayment, repaidBefore, loan);
    if (split.error) return fail(split.error);
    lines.push({ amount: -split.principal, description: `${tag} aflossing Mollie Capital`, account: ACCOUNT_NAMES.aflossing });
    if (cents(split.interest)) lines.push({ amount: -split.interest, description: `${tag} rente Mollie Capital`, account: ACCOUNT_NAMES.rente });
  }

  const total = round2(lines.reduce((s, l) => s + l.amount, 0));
  if (cents(total) !== cents(parts.net)) return fail(`its lines add up to € ${total.toFixed(2)}, the payout is € ${parts.net.toFixed(2)}`);
  return { tag, lines, invoices: [...seen], costs, ...(split || {}) };
}

/**
 * Writes the Kruisposten payments of every Mollie payout whose bank line is
 * unbooked and that has none yet. Returns the payments made (or, dry, the
 * ones it would make) and the payouts that could not be explained.
 *
 * deps: { store (createMolliePayoutsStore), mollie(path) → JSON (reporting
 * token), rompslomp (createPayment) }
 * unbooked: unbooked payments; allPayments: every payment of the period;
 * docs: indexDocuments(); kruisposten: { id, path }.
 */
export async function writeMolliePayouts({ deps, unbooked, allPayments, docs, kruisposten, dry = true, log = () => {} }) {
  const { store, mollie, rompslomp } = deps;
  const bankLines = unbooked.filter((p) => /mollie/i.test(text(p.description)) && settlementRefIn(p.description) && !/kruisposten/.test(text(p.account_path)));
  if (!bankLines.length) return { made: [], review: [], payouts: 0 };

  // Every settlement: the repayments run from the loan's start, oldest first.
  const settlements = [];
  let next = `/settlements?limit=250`;
  for (let page = 0; next && page < 20; page++) {
    const data = await mollie(next);
    settlements.push(...(data?._embedded?.settlements || []));
    const href = data?._links?.next?.href || "";
    next = href ? href.replace(/^https:\/\/api\.mollie\.com\/v2/, "") : "";
  }
  const parts = settlements.map(settlementParts).filter((s) => s.reference).sort((a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference));
  const repaidBefore = new Map();
  let running = 0;
  for (const s of parts) { repaidBefore.set(s.reference, round2(running)); running = round2(running + s.repayment); }
  const byRef = new Map(parts.map((s) => [s.reference, s]));

  const made = [];
  const review = [];
  const claimed = new Set();
  let index = null;
  for (const p of bankLines.sort((a, b) => text(a.paid_at).localeCompare(text(b.paid_at)))) {
    const reference = settlementRefIn(p.description);
    const s = byRef.get(reference);
    const tag = payoutTag(reference);
    if (!s) { review.push({ payment: p, reason: `Mollie payout ${reference} not found at Mollie` }); continue; }
    if (s.date && s.date < PAYOUTS_FROM) continue;
    if (cents(s.net) !== cents(p.amount)) { review.push({ payment: p, reason: `Mollie payout ${reference} is € ${s.net.toFixed(2)}, the bank line € ${round2(p.amount).toFixed(2)}` }); continue; }
    // Written before: the linking adds them up against the bank line.
    if (allPayments.some((x) => text(x.description).startsWith(tag))) continue;

    try {
      index = index || await store.batchIndex();
      const detail = await store.get(s.id, { index });
      const plan = planPayout({ parts: s, payments: detail.payments, docs, repaidBefore: repaidBefore.get(reference) || 0, claimed });
      if (plan.error) { review.push({ payment: p, reason: plan.error }); continue; }
      plan.invoices.forEach((n) => claimed.add(n));
      const paidAt = text(p.paid_at).slice(0, 10);
      for (const line of plan.lines) {
        if (dry) { made.push({ id: `dry:${reference}:${made.length}`, amount: line.amount, description: line.description, account_path: kruisposten.path, paid_at: paidAt, dry: true }); continue; }
        const row = await rompslomp.createPayment({ amount: line.amount, description: line.description, accountId: kruisposten.id, accountPath: kruisposten.path, paidAt });
        made.push({ id: row?.id, amount: line.amount, description: line.description, account_path: kruisposten.path, paid_at: paidAt });
      }
    } catch (err) {
      review.push({ payment: p, reason: `Mollie payout ${reference}: ${err.message}` });
    }
  }
  log(`mollie payouts: ${bankLines.length} unbooked, ${dry ? "would write" : "wrote"} ${made.length} Kruisposten payments, ${review.length} to review`);
  return { made, review, payouts: bankLines.length };
}
