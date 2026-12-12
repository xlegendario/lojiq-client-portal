// admin/externalSalesCancel.js
//
// Taking a pair off a deal, and giving money back (blocks 7 and 10, rewritten
// 24-09-2026 to Dario's own four outcomes).
//
// A cancel is always the whole pair, for the whole amount. What differs is
// where the shoe ended up, and that decides two things: whether the unit can
// be sold again, and whether the stock goes back into the books.
//
//   Return         it comes back to us - Available again, stock back
//   Store Consign  it stays at the buyer's shop and we took it over from the
//                  deal - Available again (we can sell it, he ships it for
//                  us), stock back
//   Lost           gone on the way - not sellable, and the stock stays
//                  written off, because we no longer have it
//   Written Off    the buyer keeps it (damaged, settled that way) - the same:
//                  off the bill, but the stock is really gone
//
// The unit says which of the four it is (Cancel Status), keeps the deal it
// came off (External Deal ID) and carries the story in Item Condition, so
// months later it is still clear where a pair went and why.
//
// A discount is not a cancel: the pair stays sold, only cheaper. The invoice
// is credited and written again for less, and the stock correction stays
// exactly as it was - the shoe did leave.

import { ExternalSalesError, dealId, round2 } from "./externalSalesSync.js";
import { invoicePlanFor, ROUTES } from "./externalSalesInvoicing.js";

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

/*
 * What the buyer actually handed over.
 *
 * On a deal paid in one go there is often no paid_amount at all - being
 * paid said it - so the total stands in for it. Once a discount or a cancel
 * has made the total smaller, that is no longer true and the written-down
 * amount is the larger of the two. Whichever is bigger is the money that
 * came in.
 */
export const whatCameIn = (sale = {}) => Math.max(
  round2(sale.paid_amount),
  sale.payment_status === "paid" ? round2(sale.total_selling_price) : 0
);
const UUID = /^[0-9a-f-]{36}$/i;

/*
 * The four ways a pair leaves a deal.
 *
 *   status     what the Inventory Unit's Cancel Status says
 *   available  whether it can be sold again
 *   stockBack  whether the stock correction is undone in Rompslomp
 *   toPartner  whether a partner's pair goes back on his shelf; with Store
 *              Consign we have taken it over, so it does not
 */
export const CANCEL_OUTCOMES = {
  return: { status: "Return", available: true, stockBack: true, toPartner: true, say: (buyer) => `Return from ${buyer}` },
  store_consign: { status: "Store Consign", available: true, stockBack: true, toPartner: false, say: (buyer) => `At ${buyer}` },
  lost: { status: "Lost", available: false, stockBack: false, toPartner: false, say: (buyer) => `Lost on the way to ${buyer}` },
  written_off: { status: "Written Off", available: false, stockBack: false, toPartner: false, say: (buyer) => `Written off, kept by ${buyer}` },
  /*
   * The fifth, and only for a pair that came from a consignor: we are not
   * buying it after all. He keeps the shoe and we keep nothing - no unit to
   * sell, no payout to make, and the purchase credited.
   *
   * The other four all mean the pair is ours: that is what a cancel is when
   * we bought a shoe and the sale fell through. This one undoes the buying
   * itself, which only makes sense while the pair never really left him.
   */
  to_consignor: {
    status: "Return",
    available: false,
    stockBack: true,
    toPartner: false,
    toConsignor: true,
    say: (buyer) => `Back to the consignor (${buyer} cancelled)`
  },
  /*
   * The rest of the returns flow's choices (admin/returns.js
   * EXTERNAL_OUTCOMES, 03-11-2026). What they do to the unit, the seller and
   * the purchase is the returns flow's; here only whether the credit puts the
   * stock back.
   */
  seller_gone: { status: "Return", available: false, stockBack: true, toPartner: false, say: (buyer) => `The seller no longer has it (${buyer} cancelled)` },
  flawed: { status: "Return", available: false, stockBack: true, toPartner: false, say: (buyer) => `Flawed, the seller keeps it (${buyer} cancelled)` },
  in_warehouse: { status: "Return", available: true, stockBack: true, toPartner: false, say: (buyer) => `In our warehouse (${buyer} cancelled)` },
  send_back: { status: "Return", available: false, stockBack: true, toPartner: false, say: (buyer) => `Back to the seller (${buyer} cancelled)` },
  troubled: { status: "Return", available: false, stockBack: true, toPartner: false, say: (buyer) => `Troubled Stock (${buyer} cancelled)` },
  partner_shelf: { status: "Return", available: false, stockBack: true, toPartner: true, say: (buyer) => `Back on the partner's shelf (${buyer} cancelled)` },
  lost_here: { status: "Lost", available: false, stockBack: false, toPartner: false, say: (buyer) => `Lost here (${buyer} cancelled)` }
};

export const buyerOf = (sale) => text(sale.buyer_company) || text(sale.buyer_name) || "the buyer";

/*
 * What the unit says about itself afterwards: where the pair is, which deal
 * it came off and when. Written in front of what the unit already said, so
 * its own history survives.
 */
export function conditionNote(sale, outcome, when = new Date()) {
  const rule = CANCEL_OUTCOMES[outcome];
  if (!rule) return "";

  const day = when.toISOString().slice(0, 10).split("-").reverse().join("-");
  return `${rule.say(buyerOf(sale))} (${dealId(sale)}, ${day})`;
}

// The note goes in front, what was already there stays behind it: the unit's
// own history (a scuff, a missing insole) is worth more than a tidy field.
export function conditionWith(note, existing) {
  const before = text(existing);
  if (!note) return before;
  if (before.startsWith(note)) return before;
  return before ? `${note} - ${before}` : note;
}

/*
 * What cancelling these pairs does to the deal, worked out before anything
 * is written: the money left, whether the books have to be redone, and what
 * has to go back to the buyer.
 */
/*
 * Credits a cancel made before it stopped halfway (EXTD-000189, 12-12-2026:
 * the books went through, the pairs were refused by the database). A credit
 * is left over when nothing came after it: no pair was cancelled and no
 * invoice was written since. Trying again uses these instead of finding
 * nothing open, which would have left the rest of the deal uninvoiced.
 */
export function leftOverCredits({ pairs = [], invoices = [] }) {
  const time = (value) => (value ? Date.parse(value) || 0 : 0);
  const after = Math.max(
    0,
    ...pairs.map((pair) => time(pair.cancelled_at)),
    ...invoices.filter((i) => i.kind === "sale").map((i) => time(i.created_at))
  );
  return invoices.filter((i) => i.kind === "credit" && i.credits_invoice_id && time(i.created_at) > after);
}

export function cancelPlan({ sale, pairs, pairIds, invoices = [] }) {
  const live = pairs.filter((pair) => !pair.cancelled_at);
  const chosen = live.filter((pair) => pairIds.includes(pair.id));
  const problems = [];

  if (!chosen.length) problems.push("Pick at least one pair that is still on the deal.");
  if (sale.payment_status === "cancelled") problems.push("This deal is already cancelled.");

  const priced = live.every((pair) => pair.selling_price !== null && pair.selling_price !== undefined);
  if (!priced && live.length > 1) {
    problems.push("Enter the selling price per pair first: without it there is no way to say what this pair was worth.");
  }

  const remaining = live.filter((pair) => !pairIds.includes(pair.id));

  /*
   * What a pair was worth. Older deals have the price on the deal and not on
   * the pair; with one pair on it those are the same number.
   */
  const worth = (pair) => (pair.selling_price === null || pair.selling_price === undefined
    ? (live.length === 1 ? round2(sale.total_selling_price) : 0)
    : round2(pair.selling_price));

  const cancelledValue = round2(chosen.reduce((sum, pair) => sum + worth(pair), 0));
  const newTotal = remaining.length
    ? (priced ? round2(remaining.reduce((sum, pair) => sum + Number(pair.selling_price || 0), 0)) : round2(sale.total_selling_price))
    : 0;

  const openInvoices = invoices.filter((i) => i.kind === "sale" && !invoices.some((c) => c.credits_invoice_id === i.id));
  const leftOver = leftOverCredits({ pairs, invoices });
  const paid = whatCameIn(sale);
  const refund = round2(Math.max(0, paid - round2(sale.refunded_amount) - newTotal));

  return {
    ok: !problems.length,
    problems,
    pairs: chosen,
    remaining,
    cancelled_value: cancelledValue,
    new_total: newTotal,
    // Everything invoiced is credited; what is left is invoiced again.
    credits: openInvoices.map((i) => i.invoice_number || i.rompslomp_invoice_id),
    // Credits an earlier try already made, picked up instead of made again.
    resumed: leftOver.map((c) => c.invoice_number || c.rompslomp_invoice_id),
    reinvoice: Boolean((openInvoices.length || leftOver.length) && remaining.length),
    refund,
    ends_deal: !remaining.length
  };
}

/*
 * A discount on pairs that stay sold. The buyer keeps the shoes, so the
 * stock correction is untouched - only the price drops, and with it the
 * margin and the VAT over that margin. Worked out here before anything is
 * written, the same way a cancel is.
 */
export function discountPlan({ sale, pairs, wanted = [], invoices = [] }) {
  const live = pairs.filter((pair) => !pair.cancelled_at);
  const problems = [];
  const lines = [];

  if (sale.payment_status === "cancelled") problems.push("This deal is cancelled: there is nothing left to discount.");
  if (!wanted.length) problems.push("Enter a discount on at least one pair.");

  for (const row of wanted) {
    const pair = live.find((p) => p.id === text(row.id));
    const amount = round2(row.amount);

    if (!pair) {
      problems.push("One of those pairs is no longer on this deal.");
      continue;
    }

    /*
     * Older deals carry the price on the deal and not on the pair. With one
     * pair on it that is the same number, so the discount can still be given.
     */
    const was = pair.selling_price === null || pair.selling_price === undefined
      ? (live.length === 1 ? round2(sale.total_selling_price) : 0)
      : round2(pair.selling_price);

    if (!(was > 0)) {
      problems.push(`Enter the selling price of ${pair.item_id || pair.sku || "the pair"} first: a discount is taken off a price.`);
      continue;
    }
    if (!(amount > 0)) {
      problems.push(`Enter what comes off ${pair.item_id || pair.sku || "the pair"}.`);
      continue;
    }
    if (amount >= was) {
      problems.push(`${amount.toFixed(2)} off ${pair.item_id || pair.sku || "the pair"} is its whole price of ${was.toFixed(2)}: cancel the pair instead.`);
      continue;
    }

    /*
     * What the seller gives up of it, if he does.
     *
     * The discount only ever touched the selling side, so when the seller
     * took part of it his lower payout was typed into Airtable by hand and
     * the pair kept its old purchase price - EXTD-000098 showed EUR 10 profit
     * in Earnings on a pair that made EUR 30.
     */
    const sellerAmount = round2(row.seller_amount);
    const purchaseWas = round2(pair.purchase_price_ex_vat);

    if (sellerAmount < 0) {
      problems.push(`What the seller gives up on ${pair.item_id || pair.sku || "the pair"} cannot be negative.`);
      continue;
    }
    if (sellerAmount > 0 && !(purchaseWas > sellerAmount)) {
      problems.push(`${sellerAmount.toFixed(2)} off the seller of ${pair.item_id || pair.sku || "the pair"} is more than his payout of ${purchaseWas.toFixed(2)}.`);
      continue;
    }

    lines.push({
      id: pair.id,
      pair: pair.item_id || pair.sku || "",
      amount,
      reason: text(row.reason),
      was,
      becomes: round2(was - amount),
      discount_so_far: round2(round2(pair.discount) + amount),
      seller_amount: sellerAmount,
      purchase_was: purchaseWas,
      purchase_becomes: sellerAmount > 0 ? round2(purchaseWas - sellerAmount) : null,
      unit: text(pair.inventory_unit_record_id),
      partner: Boolean(text(pair.partner_stock_id)),
      purchase_expense_id: text(pair.purchase_expense_id)
    });
  }

  const given = round2(lines.reduce((sum, line) => sum + line.amount, 0));
  const newTotal = round2(live.reduce((sum, pair) => {
    const line = lines.find((l) => l.id === pair.id);
    return sum + (line ? line.becomes : round2(pair.selling_price));
  }, 0));

  const openInvoices = invoices.filter((i) => i.kind === "sale" && !invoices.some((c) => c.credits_invoice_id === i.id));
  const paid = whatCameIn(sale);

  return {
    ok: !problems.length && lines.length > 0,
    problems,
    lines,
    given,
    new_total: newTotal,
    credits: openInvoices.map((i) => i.invoice_number || i.rompslomp_invoice_id),
    // Credited and written again for less; the journal follows the new price.
    reinvoice: Boolean(openInvoices.length),
    refund: round2(Math.max(0, paid - round2(sale.refunded_amount) - newTotal))
  };
}

/*
 * A deal that turns out to be worth something else.
 *
 * A discount only goes down, and a sale that goes UP - the buyer agrees to
 * pay the shipping, a pair is swapped for a dearer one - had no route at
 * all. It was being done by hand in Rompslomp, where the portal never saw
 * it and the deal kept saying the old number.
 *
 * Prices in, not amounts off: you type what the pair is worth now. What
 * follows is the same three steps a discount already takes - the open
 * invoice credited in full, the prices written, a new invoice made and
 * mailed - because an invoice is never edited. The credit is the record
 * that the first one was wrong.
 */
/*
 * A credit note and the invoice that takes its place both stay open in
 * Rompslomp. Together they come down to what the buyer still owes, so the
 * books are right, but no bank payment will ever match either one: settling a
 * credit note against an invoice is something only Rompslomp itself does, and
 * the bank link never sees it. So the log names the two documents.
 *
 * Nothing to say when the deal ends with the credit - a refund by bank matches
 * that one on its own.
 */
export const settleInRompslomp = (creditNotes, made) =>
  creditNotes.length && made.length
    ? [`In Rompslomp, settle ${creditNotes.join(", ")} against ${made.join(", ")}: no payment comes in for either.`]
    : [];

/*
 * What a pair's price is on its Inventory Unit.
 *
 * "Selling Price" on a unit is without VAT everywhere in the business, and
 * Airtable works every profit out from it - so a Dutch 21% sale goes on at
 * the price over 1.21. Margin goods carry the gross price (the tax sits in
 * the margin) and a reverse-charged sale already is the net price. The
 * broker deal writes the unit the same way when the pair is bought.
 */
export const unitSellingPrice = (amount, sellingVatType) =>
  round2(text(sellingVatType) === "VAT21" ? Number(amount) / 1.21 : Number(amount));

export function repricePlan({ sale, pairs, wanted = [], invoices = [] }) {
  const live = pairs.filter((pair) => !pair.cancelled_at);
  const problems = [];
  const lines = [];

  if (sale.payment_status === "cancelled") problems.push("This deal is cancelled: there is nothing left to reprice.");
  if (!wanted.length) problems.push("Enter a new price for at least one pair.");

  for (const row of wanted) {
    const pair = live.find((p) => p.id === text(row.id));
    const becomes = round2(row.price);

    if (!pair) {
      problems.push("One of those pairs is no longer on this deal.");
      continue;
    }

    /*
      Older deals carry the price on the deal and not on the pair. With one
      pair on it that is the same number.
    */
    const was = pair.selling_price === null || pair.selling_price === undefined
      ? (live.length === 1 ? round2(sale.total_selling_price) : 0)
      : round2(pair.selling_price);

    if (!(becomes > 0)) {
      problems.push(`Enter what ${pair.item_id || pair.sku || "the pair"} is worth now; nothing is cancelled here.`);
      continue;
    }

    if (Math.abs(becomes - was) < 0.005) continue;

    lines.push({
      id: pair.id,
      pair: pair.item_id || pair.sku || "",
      was,
      becomes,
      difference: round2(becomes - was)
    });
  }

  if (!problems.length && !lines.length) problems.push("Those are the prices the deal already has.");

  const newTotal = round2(live.reduce((sum, pair) => {
    const line = lines.find((l) => l.id === pair.id);
    if (line) return sum + line.becomes;

    return sum + (pair.selling_price === null || pair.selling_price === undefined
      ? (live.length === 1 ? round2(sale.total_selling_price) : 0)
      : round2(pair.selling_price));
  }, 0));

  const openInvoices = invoices.filter((i) => i.kind === "sale" && !invoices.some((c) => c.credits_invoice_id === i.id));

  // What is actually held, after anything already sent back.
  const paid = round2(whatCameIn(sale) - round2(sale.refunded_amount));

  /*
    An invoice that is still unpaid is corrected and sent again, keeping its
    number; crediting it would leave two documents open, because Rompslomp's
    API cannot tie a credit note to the invoice it credits.

    That only holds when the deal still needs exactly the invoices it has: the
    same VAT routes, no more and no fewer. A change that moves a pair onto
    another route needs a different set of invoices, and then the old ones are
    credited and written again.
  */
  const nextPairs = live.map((pair) => {
    const line = lines.find((l) => l.id === pair.id);
    return line ? { ...pair, selling_price: line.becomes } : pair;
  });

  const next = invoicePlanFor({ ...sale, total_selling_price: newTotal }, nextPairs, { invoiced: true });
  const wantedRoutes = new Set(next.invoices.map((i) => i.route));
  const openRoutes = new Set(openInvoices.map((i) => i.vat_route));

  const sameRoutes = next.ok
    && wantedRoutes.size === openRoutes.size
    && [...wantedRoutes].every((route) => openRoutes.has(route));

  /*
    And nothing may have been paid yet. Once money has come in, the invoice is
    settled in Rompslomp and changing it would leave the payment sitting on an
    amount that no longer exists, so those are credited. The invoice itself is
    asked again when it is changed - this only decides which way to go.
  */
  const untouched = !["paid", "partially_paid"].includes(sale.payment_status) && round2(sale.paid_amount) === 0;
  const canAmend = Boolean(openInvoices.length) && sameRoutes && untouched;

  return {
    ok: !problems.length && lines.length > 0,
    problems,
    lines,
    was_total: round2(sale.total_selling_price),
    new_total: newTotal,
    difference: round2(newTotal - round2(sale.total_selling_price)),
    amend: canAmend ? openInvoices.map((i) => i.invoice_number || i.rompslomp_invoice_id) : [],
    credits: canAmend ? [] : openInvoices.map((i) => i.invoice_number || i.rompslomp_invoice_id),
    reinvoice: Boolean(openInvoices.length) && !canAmend,
    // Money that has to move after the change, in whichever direction.
    refund: round2(Math.max(0, paid - newTotal)),
    to_collect: round2(Math.max(0, newTotal - paid))
  };
}

/*
 * deps:
 *   db          createSupabaseRest
 *   airtable    update, byIds (main base) - Inventory Units
 *   invoicing   credit, invoice (admin/externalSalesInvoicing.js)
 *   purchases   createPurchaseExpense - the purchase of a partner pair
 */
export function createExternalSalesCancel({ db, airtable, invoicing, purchases = null, returnToConsignor = null, returnsFlow = null }) {
  /*
   * Something that is left for a person to do goes in the deal's own notes as
   * well as the log. The log under the panel is gone the moment it is closed,
   * and nobody is going to remember a settlement they saw once.
   */
  async function noteTodo(sale, lines, by) {
    if (!lines.length) return;

    await db.insert("external_sale_notes", [{
      sale_id: sale.id,
      written_by: text(by) || null,
      body: lines.join(" ")
    }]).catch(() => {});
  }

  /*
   * Undo the purchase of a pair we are not buying after all, the way the
   * returns flow does it (admin/returns.js): a credit expense, and - since
   * no money moved for either - a pair of payments on Kruisposten that
   * settles the two. Linking those is Rompslomp UI work, so it becomes a
   * note on the deal. Nothing here throws: what fails is a note too, never
   * a line in a log nobody reads.
   */
  async function undoPurchase(sale, pair, { paid = false } = {}) {
    const deal = dealId(sale);
    const what = `${text(pair.item_id) || "the pair"} (${deal})`;

    if (text(pair.purchase_credit_expense_id)) return [];
    if (!purchases || !text(pair.purchase_expense_id)) {
      return [`Rompslomp (Payout): credit the purchase of ${what} by hand.`];
    }

    let credit;
    try {
      credit = await purchases.credit({ expenseId: text(pair.purchase_expense_id), deal });
    } catch (err) {
      return [`Rompslomp (Payout): credit the purchase of ${what} by hand (${err.message}).`];
    }

    await db.patch(`external_sale_pairs?id=eq.${pair.id}`, { purchase_credit_expense_id: credit.expense_id }).catch(() => {});

    const original = credit.original_number || `Purchase Order ${deal}`;
    const against = credit.expense_number || `Credit Purchase Order ${deal}`;

    if (paid) return [`Rompslomp (Payout): the purchase of ${what} was already paid; once the money is back, link it to credit ${against}.`];
    if (!credit.amount) return [`Rompslomp (Payout): settle purchase ${original} of ${what} against its credit ${against}.`];

    try {
      await purchases.kruispost({ amount: credit.amount, original, credit: against, deal });
      return [`Rompslomp (Payout): link the two Kruisposten payments "Kruispost ${deal}" to purchase ${original} and credit ${against} (${what}).`];
    } catch (err) {
      return [`Rompslomp (Payout): settle purchase ${original} of ${what} against its credit ${against} (${err.message}).`];
    }
  }

  /*
   * The buyer's side of a cancel, as the returns flow does it for an order:
   * nothing paid -> each credited invoice and its credit settle each other on
   * Kruisposten; paid in full -> the credit settles the new invoice, and what
   * is left is a refund. Anything else is a to-do, never a guess. What is left
   * for Dario comes back as to-dos for the RET line.
   */
  async function settleBuyer(sale, { credited, made, refund, log }) {
    const deal = dealId(sale);
    const todos = [];
    const item = (textValue, kind) => ({ id: Math.random().toString(36).slice(2, 10), kind, text: textValue, done: false });
    const paid = round2(sale.paid_amount);

    try {
      if (!paid && sale.payment_status !== "paid") {
        for (const c of credited) {
          if (!c.amount) continue;
          await invoicing.settle({ deal, plus: c.of, minus: c.credit, amount: c.amount });
          log.push(`Two payments of € ${c.amount.toFixed(2)} on Kruisposten for ${c.of} and ${c.credit}.`);
          todos.push(item(`In Rompslomp, link the two Kruisposten payments "Kruispost ${deal}" to ${c.of} and ${c.credit}.`, "link_kruispost"));
        }
      } else if (sale.payment_status === "paid" && credited.length === 1 && made.length <= 1) {
        const [c] = credited;
        const next = made[0];
        if (next && round2(next.amount_incl_vat) > 0) {
          await invoicing.settle({ deal, plus: next.invoice_number, minus: c.credit, amount: round2(next.amount_incl_vat) });
          log.push(`Two payments of € ${round2(next.amount_incl_vat).toFixed(2)} on Kruisposten for ${next.invoice_number} and ${c.credit}.`);
          todos.push(item(`In Rompslomp, link the two Kruisposten payments "Kruispost ${deal}" to ${next.invoice_number} and ${c.credit}.`, "link_kruispost"));
        }
        if (refund > 0) todos.push(item(`${buyerOf(sale)} paid ${deal} in full: refund € ${refund.toFixed(2)}, register it on the deal and link that bank line to ${c.credit}.`, "refund_store"));
      } else if (credited.length) {
        todos.push(item(`In Rompslomp, settle ${credited.map((c) => c.credit).join(", ")} against ${[...credited.map((c) => c.of), ...made.map((i) => i.invoice_number)].join(", ")}${refund > 0 ? ` and refund € ${refund.toFixed(2)}` : ""}: ${deal} was partly paid.`, refund > 0 ? "refund_store" : "link_kruispost"));
      }
    } catch (err) {
      todos.push(item(`In Rompslomp, settle the credit of ${deal} by hand (${err.message}).`, "link_kruispost"));
    }

    return todos;
  }

  async function load(id) {
    if (!UUID.test(text(id))) throw new ExternalSalesError("Unknown deal.");
    const [sale] = await db.get(`external_sales?select=*&id=eq.${text(id)}`);
    if (!sale) throw new ExternalSalesError("That deal no longer exists.", 404);

    const pairs = await db.get(`external_sale_pairs?select=*&sale_id=eq.${sale.id}&order=created_at.asc`);
    const links = await db.get(`external_sale_invoice_deals?select=invoice_id&sale_id=eq.${sale.id}`);
    const invoices = links.length
      ? await db.get(`external_sale_invoices?select=*&id=in.(${links.map((l) => `"${l.invoice_id}"`).join(",")})`)
      : [];

    return { sale, pairs, invoices };
  }

  async function plan(id, pairIds = []) {
    const { sale, pairs, invoices } = await load(id);
    return cancelPlan({ sale, pairs, pairIds: pairIds.map(text), invoices });
  }

  /*
   * Every pair put where its outcome says it is: the unit gets its Cancel
   * Status, keeps the deal it came off and carries the story, and a
   * partner's pair goes back on his shelf only when it really returns to us
   * and we had not paid for it yet.
   */
  async function releaseUnits(sale, pairs, outcomes) {
    const ids = pairs.map((pair) => text(pair.inventory_unit_record_id)).filter(Boolean);
    if (!ids.length) return [];

    const found = await airtable.byIds("Inventory Units", ids, ["Item Condition", "Payment Status"]).catch(() => new Map());
    const failed = [];
    const todos = [];

    for (const pair of pairs) {
      const outcome = outcomes.get(pair.id);
      const rule = CANCEL_OUTCOMES[outcome];
      const unitId = text(pair.inventory_unit_record_id);
      if (!rule || !unitId) continue;

      const unit = found.get(unitId) || {};
      const paidToPartner = text(unit["Payment Status"]) === "Paid";

      /*
       * A partner's pair goes home only on a real return, and only while we
       * still owe him for it: once paid it is ours, and with Store Consign
       * we took it over on purpose.
       */
      /*
       * Back to the consignor: the purchase is undone.
       *
       * Only while we still owe him - once he has been paid the pair is
       * ours and this is an ordinary return. The portal puts his stock
       * back and tells him, but only if the shoe never left his hands;
       * from the post he puts it back himself.
       */
      if (rule.toConsignor && text(pair.consignor_fulfillment_status) && !paidToPartner) {
        todos.push(...await undoPurchase(sale, pair));

        const [line] = await db.get(`deal_lines?select=id&external_sale_pair_id=eq.${pair.id}`).catch(() => []);

        if (returnToConsignor && line?.id) {
          await returnToConsignor({
            deal_line_id: line.id,
            deal_id: dealId(sale),
            shipped: text(pair.consignor_shipping_status) === "Shipped"
          }).catch((err) => console.error(`[external sales] ${pair.item_id} was not returned to the consignor:`, err.message));
        }

        try {
          await airtable.update("Inventory Units", unitId, {
            "Availability Status": "Inactive",
            "Cancel Status": rule.status,
            "Verification Status": "Cancelled",
            // Off the payout list: there is no purchase left to pay for. The
            // Payment Note is the bank's and stays as it is.
            "Payment Status": null,
            "Item Condition": conditionWith(conditionNote(sale, outcome), text(unit["Item Condition"]))
          });
        } catch (err) {
          failed.push(`${pair.item_id || unitId}: ${err.message}`);
        }

        continue;
      }

      if (pair.partner_stock_id && rule.toPartner && !paidToPartner) {
        todos.push(...await undoPurchase(sale, pair));

        await db.patch(`partner_stock?id=eq.${pair.partner_stock_id}`, {
          status: "in_stock",
          sold_at: null,
          sold_ref: null,
          inventory_unit_id: null
        }).catch((err) => console.error(`[external sales] partner pair ${pair.partner_stock_id} not put back:`, err.message));

        try {
          await airtable.update("Inventory Units", unitId, {
            "Availability Status": "Inactive",
            "Cancel Status": rule.status,
            "Item Condition": conditionWith(conditionNote(sale, outcome), text(unit["Item Condition"]))
          });
        } catch (err) {
          failed.push(`${pair.item_id || unitId}: ${err.message}`);
        }

        continue;
      }

      try {
        await airtable.update("Inventory Units", unitId, {
          // Sellable again, or off the shelf for good.
          "Availability Status": rule.available ? "Available" : "Inactive",
          "Cancel Status": rule.status,
          /*
           * Back on the shelf means back to no price: the sale it was
           * going for did not happen, and leaving the number on it would
           * have Airtable counting profit on a pair nobody bought.
           */
          ...(rule.available ? { "Selling Price": null } : {}),
          // The deal it came off stays on the unit: without it nothing says
          // which sale a lost or consigned pair belonged to.
          "Item Condition": conditionWith(conditionNote(sale, outcome), text(unit["Item Condition"]))
        });
      } catch (err) {
        failed.push(`${pair.item_id || unitId}: ${err.message}`);
      }
    }

    await noteTodo(sale, todos, "");
    return failed;
  }

  /*
   * The same undo for a pair cancelled before it existed, or cancelled with
   * the wrong outcome and corrected afterwards (CS-008267, 03-11-2026).
   * Once per pair: the credit it made is written on it.
   */
  async function undoPurchaseOf(pairId) {
    if (!UUID.test(text(pairId))) throw new ExternalSalesError("Unknown pair.");
    const [pair] = await db.get(`external_sale_pairs?select=*&id=eq.${text(pairId)}`);
    if (!pair) throw new ExternalSalesError("That pair no longer exists.", 404);
    if (!pair.cancelled_at || !["to_consignor", "return"].includes(text(pair.cancel_outcome))) {
      throw new ExternalSalesError("Only a cancelled pair that went back to its consignor or partner is undone.");
    }
    if (text(pair.purchase_credit_expense_id)) {
      return { already: true, credit_expense_id: pair.purchase_credit_expense_id, todos: [] };
    }

    const [sale] = await db.get(`external_sales?select=*&id=eq.${pair.sale_id}`);
    const unitId = text(pair.inventory_unit_record_id);
    const unit = unitId ? (await airtable.byIds("Inventory Units", [unitId], ["Payment Status"]).catch(() => new Map())).get(unitId) || {} : {};

    const todos = await undoPurchase(sale, pair, { paid: text(unit["Payment Status"]) === "Paid" });
    await noteTodo(sale, todos, "");
    return { already: false, todos };
  }

  /*
   * Cancel one or more pairs. The order is deliberate: the books first,
   * because that is the part that can refuse (Rompslomp down, a VAT route it
   * cannot reverse), and a deal whose pairs are already released but whose
   * invoice still stands is the worst place to stop.
   */
  async function cancelPairs(id, { pairs: chosen = [], pair_ids: pairIds = [], reason = "", outcome = "", by = "" } = {}) {
    /*
     * Every pair with its own outcome: one can come back while another was
     * lost on the same deal. A plain list of ids with one outcome is taken
     * too, which is all a single-pair deal needs.
     */
    const asked = (Array.isArray(chosen) && chosen.length
      ? chosen
      : (Array.isArray(pairIds) ? pairIds : [pairIds]).map((pairId) => ({ id: pairId, outcome })))
      .map((row) => ({ id: text(row?.id), outcome: text(row?.outcome) || text(outcome) }))
      .filter((row) => row.id);

    const { sale, pairs, invoices } = await load(id);
    const result = cancelPlan({ sale, pairs, pairIds: asked.map((row) => row.id), invoices });

    if (!result.ok) throw new ExternalSalesError(result.problems.join(" "));

    const outcomes = new Map();
    for (const row of asked) {
      if (!CANCEL_OUTCOMES[row.outcome]) {
        throw new ExternalSalesError(`"${row.outcome || "nothing"}" is not a way to cancel a pair: choose what happens to it.`);
      }
      outcomes.set(row.id, row.outcome);
    }

    const log = [];

    /*
     * 1. The books. What was invoiced is credited in full, but the stock of
     * a pair that is gone for good stays written off: only what comes back
     * to us is put back.
     */
    const keepStockOut = result.pairs
      .filter((pair) => !CANCEL_OUTCOMES[outcomes.get(pair.id)]?.stockBack)
      .map((pair) => pair.id);

    const creditNotes = [];
    const credited = [];

    for (const invoice of invoices.filter((i) => i.kind === "sale" && !invoices.some((c) => c.credits_invoice_id === i.id))) {
      const out = await invoicing.credit(sale.id, invoice.id, { keepStockOut });
      creditNotes.push(out.credit);
      credited.push({ route: invoice.vat_route, credit: out.credit, of: out.of, amount: round2(invoice.amount_incl_vat), journaled: Boolean(invoice.journal_entry_id) });
      log.push(`${out.credit} credits ${out.of}`);
    }

    for (const credit of leftOverCredits({ pairs, invoices })) {
      const of = invoices.find((i) => i.id === credit.credits_invoice_id) || {};
      creditNotes.push(credit.invoice_number);
      credited.push({ route: credit.vat_route || of.vat_route, credit: credit.invoice_number, of: of.invoice_number, amount: round2(of.amount_incl_vat), journaled: Boolean(of.journal_entry_id) });
      log.push(`${credit.invoice_number} credits ${of.invoice_number} (made by the earlier try)`);
    }

    // 2. The pairs come off the deal, and the money with them.
    const now = new Date().toISOString();
    for (const pair of result.pairs) {
      await db.patch(`external_sale_pairs?id=eq.${pair.id}`, {
        cancelled_at: now,
        cancel_reason: text(reason) || null,
        cancel_outcome: outcomes.get(pair.id)
      });
    }

    // What happened, in the deal's own notes, so it reads back later.
    await db.insert("external_sale_notes", [{
      sale_id: sale.id,
      written_by: text(by) || null,
      body: `Cancelled ${result.pairs.length} pair${result.pairs.length === 1 ? "" : "s"}: ` +
        result.pairs.map((pair) => `${pair.item_id || pair.sku || "a pair"} (${CANCEL_OUTCOMES[outcomes.get(pair.id)].status})`).join(", ") +
        `${text(reason) ? ` - ${text(reason)}` : ""}`
    }]).catch(() => {});

    const fields = {
      total_selling_price: result.new_total,
      bookkeeping_status: result.ends_deal
        ? (invoices.some((i) => i.kind === "sale") ? "credited" : "not_invoiced")
        : (invoices.some((i) => i.kind === "sale") ? "to_invoice" : sale.bookkeeping_status)
    };

    if (result.ends_deal) {
      fields.shipping_status = "cancelled";
      fields.payment_status = "cancelled";
      fields.cancelled_at = now;
    } else if (sale.payment_status === "paid" && result.refund > 0) {
      // Paid more than the deal is now worth: it is open again for the
      // difference until the money has gone back.
      fields.payment_status = "partially_paid";
      fields.paid_amount = round2(sale.total_selling_price);
    }

    await db.patch(`external_sales?id=eq.${sale.id}`, fields);

    // 3. What is left of the deal gets its own invoice, as any deal does.
    let made = [];
    if (result.reinvoice) {
      try {
        const out = await invoicing.invoice(sale.id, { mail: true });
        made = out.invoices;
        log.push(`New invoice ${made.map((i) => i.invoice_number).join(", ")}`);
      } catch (err) {
        log.push(`The new invoice was not made: ${err.message}. Open the deal and click Create invoice.`);
      }
    }

    // 4. The buyer's money: the documents settled on Kruisposten, or a refund.
    const dealTodos = returnsFlow ? await settleBuyer(sale, { credited, made, refund: result.refund, log }) : [];

    // 5. The pairs, wherever they now are: the returns flow, one RET line each.
    if (returnsFlow) {
      const flow = returnsFlow();
      for (const [i, pair] of result.pairs.entries()) {
        const outcomeOf = outcomes.get(pair.id);
        const route = ROUTES[pair.selling_vat_type] ? pair.selling_vat_type : credited[0]?.route;
        const books = credited.find((c) => c.route === route) || credited[0] || null;
        try {
          const out = await flow.cancelExternalPair({
            sale,
            pair,
            outcome: outcomeOf,
            reason,
            by,
            deal: dealId(sale),
            buyer: buyerOf(sale),
            books: {
              credit: books?.credit || "",
              stockBack: Boolean(books?.journaled) && CANCEL_OUTCOMES[outcomeOf].stockBack,
              costAccount: books?.journaled && ROUTES[route] ? { id: ROUTES[route].costAccountId, path: ROUTES[route].costAccountPath } : null,
              todos: i === 0 ? dealTodos : []
            }
          });
          log.push(`${pair.item_id || pair.sku}: RET-${out.row?.return_number}`);
        } catch (err) {
          log.push(`${pair.item_id || pair.sku} was cancelled on the deal, but its unit was not updated: ${err.message}`);
        }
      }
    } else {
      const failed = await releaseUnits(sale, result.pairs, outcomes);
      if (failed.length) log.push(`Could not update ${failed.length} Inventory Unit(s): ${failed.join("; ")}`);
      if (made.length) {
        const todo = settleInRompslomp(creditNotes, made.map((i) => i.invoice_number));
        log.push(...todo);
        await noteTodo(sale, todo, by);
      }
    }

    if (result.refund > 0) log.push(`Refund the buyer ${result.refund.toFixed(2)} by bank, then register it on the deal.`);

    return {
      deal: dealId(sale),
      cancelled: result.pairs.length,
      outcomes: result.pairs.map((pair) => ({ pair: pair.item_id || pair.sku, outcome: outcomes.get(pair.id) })),
      refund: result.refund,
      log
    };
  }

  /*
   * Give a discount on pairs that were sold and stay sold. The invoice is
   * credited and written again for less; nothing moves in stock, because
   * nothing came back.
   */
  async function discountPairs(id, { pairs: wanted = [], reason = "", by = "" } = {}) {
    const asked = (Array.isArray(wanted) ? wanted : [wanted])
      .map((row) => ({ id: text(row?.id), amount: Number(row?.amount), seller_amount: Number(row?.seller_amount) || 0, reason: text(row?.reason) || text(reason) }))
      .filter((row) => row.id);

    const { sale, pairs, invoices } = await load(id);
    const result = discountPlan({ sale, pairs, wanted: asked, invoices });

    if (!result.ok) throw new ExternalSalesError(result.problems.join(" ") || "Enter a discount on at least one pair.");

    const log = [];

    // 1. The books first, as with a cancel: the old invoice off, in full.
    for (const invoice of invoices.filter((i) => i.kind === "sale" && !invoices.some((c) => c.credits_invoice_id === i.id))) {
      const out = await invoicing.credit(sale.id, invoice.id);
      log.push(`${out.credit} credits ${out.of}`);
    }

    // 2. The pairs, cheaper. What was given off is kept on the pair, so a
    // price that dropped twice still reads back as two discounts.
    const now = new Date().toISOString();
    for (const line of result.lines) {
      await db.patch(`external_sale_pairs?id=eq.${line.id}`, {
        selling_price: line.becomes,
        discount: line.discount_so_far,
        discount_reason: line.reason || null,
        discounted_at: now,
        ...(line.purchase_becomes !== null ? { purchase_price_ex_vat: line.purchase_becomes } : {})
      });
    }

    /*
     * The seller's share, on the unit he is paid from: Purchase Price is what
     * Seller Payouts pays, Payment Note what it says. A unit already paid out
     * is left alone and said so - the money went at the old price.
     */
    const sellerLines = result.lines.filter((line) => line.purchase_becomes !== null);
    if (sellerLines.length) {
      const units = await airtable.byIds("Inventory Units", sellerLines.map((line) => line.unit).filter(Boolean), ["Payment Status"]).catch(() => new Map());

      for (const line of sellerLines) {
        const name = line.pair || "a pair";

        if (!line.unit) {
          log.push(`${name}: no Inventory Unit, so the seller's payout was not lowered there.`);
          continue;
        }
        if (text(units.get(line.unit)?.["Payment Status"]) === "Paid") {
          log.push(`${name}: the seller was already paid ${line.purchase_was.toFixed(2)}; get ${line.seller_amount.toFixed(2)} back from him by hand.`);
          continue;
        }

        try {
          await airtable.update("Inventory Units", line.unit, {
            "Purchase Price": line.purchase_becomes,
            "Payment Note": `€ ${line.purchase_becomes.toFixed(2)}`,
            "Selling Price": unitSellingPrice(line.becomes, pairs.find((pair) => pair.id === line.id)?.selling_vat_type)
          });
          log.push(`${name}: seller payout ${line.purchase_was.toFixed(2)} -> ${line.purchase_becomes.toFixed(2)}`);
        } catch (err) {
          log.push(`${name}: the seller's payout could not be lowered on the unit (${err.message}); do it by hand.`);
        }

        // A partner pair was bought with its own expense in Rompslomp, at the old price.
        if (line.partner && line.purchase_expense_id) {
          log.push(`${name}: purchase expense ${line.purchase_expense_id} in Rompslomp still says ${line.purchase_was.toFixed(2)}; change it to ${line.purchase_becomes.toFixed(2)}.`);
        }
      }
    }

    await db.insert("external_sale_notes", [{
      sale_id: sale.id,
      written_by: text(by) || null,
      body: `Discount ${result.given.toFixed(2)}: ` +
        result.lines.map((line) => `${line.pair || "a pair"} ${line.was.toFixed(2)} -> ${line.becomes.toFixed(2)}` +
          (line.purchase_becomes !== null ? ` (seller ${line.purchase_was.toFixed(2)} -> ${line.purchase_becomes.toFixed(2)})` : "")).join(", ") +
        `${text(reason) ? ` - ${text(reason)}` : ""}`
    }]).catch(() => {});

    const fields = { total_selling_price: result.new_total };

    if (invoices.some((i) => i.kind === "sale")) fields.bookkeeping_status = "to_invoice";

    /*
      What came in is written down, because the deal's own total is about to
      drop below it and would otherwise be the only record of it.

      FIXED - this also set the deal to "partially paid", which says money
      is still owed to us when the opposite is true: the buyer paid in full
      and is owed the difference back. It sent Dario to Mark as paid with
      a negative amount, where nothing would take it. The deal stays paid;
      what is owed back shows up under "Refund still to be paid back", and
      Mark refunded is the button that settles it.
    */
    if (sale.payment_status === "paid" && result.refund > 0) {
      fields.paid_amount = whatCameIn(sale);
    }

    await db.patch(`external_sales?id=eq.${sale.id}`, fields);

    // 3. The new, lower invoice.
    if (result.reinvoice) {
      try {
        const out = await invoicing.invoice(sale.id, { mail: true });
        log.push(`New invoice ${out.invoices.map((i) => i.invoice_number).join(", ")}`);
      } catch (err) {
        log.push(`The new invoice was not made: ${err.message}. Open the deal and click Create invoice.`);
      }
    }

    if (result.refund > 0) log.push(`Refund the buyer ${result.refund.toFixed(2)} by bank, then register it on the deal.`);

    return { deal: dealId(sale), given: result.given, new_total: result.new_total, refund: result.refund, log };
  }

  /*
   * Money sent back, by bank. Written down rather than worked out: Dario
   * makes the transfer, this records what went out and when.
   */
  async function registerRefund(id, { amount, date = "", note = "", by = "" } = {}) {
    const { sale } = await load(id);
    const value = round2(amount);

    if (!(value > 0)) throw new ExternalSalesError("Enter the amount that went back.");

    // paid_amount is what is still held: every refund already came off it,
    // so that alone is the ceiling, however often money went back before.
    const paid = round2(sale.paid_amount);
    const already = round2(sale.refunded_amount);
    if (value > paid + 0.005) {
      throw new ExternalSalesError(`That is more than came in: ${paid.toFixed(2)} is all there is to give back.`);
    }

    const when = date ? new Date(date) : new Date();
    if (Number.isNaN(when.getTime())) throw new ExternalSalesError("That is not a date.");

    const refunded = round2(already + value);
    const left = round2(paid - value);
    const open = round2(round2(sale.total_selling_price) - left);

    const [saved] = await db.patch(`external_sales?id=eq.${sale.id}`, {
      refunded_amount: refunded,
      refunded_at: when.toISOString(),
      paid_amount: round2(paid - value),
      // Everything that came in has gone back out: nothing is paid any more.
      payment_status: sale.payment_status === "cancelled"
        ? "cancelled"
        : open <= 0.005 ? "paid" : left > 0 ? "partially_paid" : "pending",
      payment_note: [
        text(sale.payment_note),
        `${when.toISOString().slice(0, 10)} - refunded ${value.toFixed(2)} by bank${text(by) ? ` by ${text(by)}` : ""}${text(note) ? `: ${text(note)}` : ""}`
      ].filter(Boolean).join("\n")
    });

    return saved;
  }

  /*
   * The three steps, in the order that keeps the books right: the old
   * invoice off in full, then the prices, then a new invoice. Crediting
   * first means the stock correction is reversed before it is booked again
   * on the new amount, so a run that dies halfway leaves a credited deal
   * rather than two live invoices.
   */
  async function repricePairs(id, { pairs: wanted = [], reason = "", by = "", mail = true } = {}) {
    const asked = (Array.isArray(wanted) ? wanted : [wanted])
      .map((row) => ({ id: text(row?.id), price: Number(row?.price) }))
      .filter((row) => row.id && Number.isFinite(row.price));

    const { sale, pairs, invoices } = await load(id);
    const result = repricePlan({ sale, pairs, wanted: asked, invoices });

    if (!result.ok) throw new ExternalSalesError(result.problems.join(" ") || "Enter a new price for at least one pair.");

    const log = [];
    const open = invoices.filter((i) => i.kind === "sale" && !invoices.some((c) => c.credits_invoice_id === i.id));

    // Credited up front only when the invoices cannot be changed; a change
    // needs the new prices on the pairs first, so it happens further down.
    const creditNotes = [];

    if (!result.amend.length) {
      for (const invoice of open) {
        const out = await invoicing.credit(sale.id, invoice.id);
        creditNotes.push(out.credit);
        log.push(`${out.credit} credits ${out.of}`);
      }
    }

    for (const line of result.lines) {
      await db.patch(`external_sale_pairs?id=eq.${line.id}`, { selling_price: line.becomes });
    }

    /*
      And on the unit, where Earnings and Airtable read the profit from.

      Without this the invoice said the new price while every unit kept the
      old one: EXTD-000189 (28-11-2026) was invoiced again at 211.75 and
      123.42 incl. VAT, and its two units went on showing a loss at the 175
      and 102 that had been entered as if they were net. A failure here does
      not undo the new invoice; it is said, so the unit can be fixed by hand.
    */
    for (const line of result.lines) {
      const pair = pairs.find((p) => p.id === line.id);
      const unitId = text(pair?.inventory_unit_record_id);
      const name = line.pair || "a pair";

      if (!unitId) {
        log.push(`${name}: no Inventory Unit, so its selling price was only changed on the deal.`);
        continue;
      }

      try {
        await airtable.update("Inventory Units", unitId, { "Selling Price": unitSellingPrice(line.becomes, pair.selling_vat_type) });
      } catch (err) {
        log.push(`${name}: the selling price on the unit could not be changed (${err.message}); do it by hand.`);
      }
    }

    await db.insert("external_sale_notes", [{
      sale_id: sale.id,
      written_by: text(by) || null,
      body: `Invoice changed ${result.was_total.toFixed(2)} -> ${result.new_total.toFixed(2)}: ` +
        result.lines.map((line) => `${line.pair || "a pair"} ${line.was.toFixed(2)} -> ${line.becomes.toFixed(2)}`).join(", ") +
        `${text(reason) ? ` - ${text(reason)}` : ""}`
    }]).catch(() => {});

    const fields = { total_selling_price: result.new_total };

    // Only a credited deal is waiting for an invoice again. One whose invoice
    // is changed keeps the invoice it has, so it stays invoiced.
    if (!result.amend.length && invoices.some((i) => i.kind === "sale")) fields.bookkeeping_status = "to_invoice";

    /*
      What came in no longer covers the deal, or covers more than it. Either
      way the deal is no longer simply "paid", and the amount held is what it
      always was - this changes the price, not the bank.
    */
    if (sale.payment_status === "paid" && (result.refund > 0 || result.to_collect > 0)) {
      fields.payment_status = "partially_paid";
      fields.paid_amount = round2(sale.total_selling_price);
    }

    await db.patch(`external_sales?id=eq.${sale.id}`, fields);

    /*
      The invoices the buyer already has are corrected, keeping their own
      numbers, and sent again as the corrected invoice. All of them are changed
      before the mail goes out, so the buyer gets one message with the whole
      deal on it, and nothing is sent at all if one of them would not change.
    */
    if (result.amend.length) {
      const changed = [];
      let failed = false;

      for (const invoice of open) {
        try {
          const out = await invoicing.amend(sale.id, invoice.id);
          changed.push(out.invoice);
          log.push(`${out.invoice} changed ${out.was.toFixed(2)} -> ${out.became.toFixed(2)}`);
        } catch (err) {
          failed = true;
          log.push(`${invoice.invoice_number || invoice.rompslomp_invoice_id} was not changed: ${err.message}`);
        }
      }

      if (failed) {
        log.push("Nothing was sent to the buyer; look at the invoice in Rompslomp first.");
      } else if (changed.length && !mail) {
        log.push(`${changed.join(", ")} was not sent: the buyer keeps the version he has until you send it.`);
      } else if (changed.length) {
        try {
          const sent = await invoicing.mailInvoices(sale.id, { corrected: true });
          log.push(`Corrected invoice ${changed.join(", ")} sent to ${sent.to}`);
        } catch (err) {
          log.push(`The corrected invoice was not sent: ${err.message}. Open the deal and click Send invoice.`);
        }
      }
    }

    if (result.reinvoice) {
      try {
        const out = await invoicing.invoice(sale.id, { mail });
        const made = out.invoices.map((i) => i.invoice_number);
        log.push(`New invoice ${made.join(", ")}`);

        const todo = settleInRompslomp(creditNotes, made);
        log.push(...todo);
        await noteTodo(sale, todo, by);
      } catch (err) {
        log.push(`The new invoice was not made: ${err.message}. Open the deal and click Create invoice.`);
      }
    }

    if (result.to_collect > 0) log.push(`${result.to_collect.toFixed(2)} still has to come in from the buyer.`);
    if (result.refund > 0) log.push(`Refund the buyer ${result.refund.toFixed(2)} by bank, then register it on the deal.`);

    return {
      deal: dealId(sale),
      was_total: result.was_total,
      new_total: result.new_total,
      difference: result.difference,
      refund: result.refund,
      to_collect: result.to_collect,
      log
    };
  }

  return { plan, cancelPairs, discountPairs, repricePairs, registerRefund, undoPurchaseOf };
}
