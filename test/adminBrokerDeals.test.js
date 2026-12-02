import test from "node:test";
import assert from "node:assert/strict";

import {
  LINE_STATES,
  VIEWS,
  createBrokerDealsStore,
  dealRow,
  lineRow,
  mountBrokerDeals
} from "../admin/adminBrokerDeals.js";

/*
 * The routes, with the body the page actually sends.
 *
 * Worth its own harness: everything else here talks to the store, and a
 * field the route forgets to pass on is invisible from there.
 */
function routes(store) {
  const handlers = new Map();
  const keep = (verb) => (path, ...fns) => handlers.set(`${verb} ${path}`, fns[fns.length - 1]);
  const router = { get: keep("GET"), post: keep("POST"), delete: keep("DELETE") };

  mountBrokerDeals(router, { store });

  return async (verb, path, body = {}, params = {}) => {
    const handler = handlers.get(`${verb} ${path}`);

    if (!handler) throw new Error(`no route for ${verb} ${path}`);

    let sent = null;
    let code = 200;

    await handler(
      { body, params, admin: { email: "test@lojiq.com" } },
      { json: (out) => { sent = out; }, status: (c) => { code = c; return { json: (out) => { sent = out; } }; } }
    );

    return { body: sent, status: code };
  };
}

/*
  Express answers with the first route that matches, and "own-stock" is a
  perfectly good :id as far as it is concerned. So both stock searches were
  answered by the deal lookup and refused as "Which deal?" - the dialog
  showed that where the pairs should have been, and searching our own shelf
  never returned a thing (EXTD-000134, 19-10-2026).

  The harness above keys handlers by their exact path, which is blind to
  this by construction, so the order itself is what is checked.
*/
test("the stock searches are mounted before the route that would swallow them", () => {
  // Per verb: express matches GET against GET routes only, and there is a
  // DELETE on the same path that has nothing to do with this.
  const gets = [];

  mountBrokerDeals(
    { get: (path) => gets.push(path), post: () => {}, delete: () => {} },
    { store: {} }
  );

  const idRoute = gets.indexOf("/api/admin/broker-deals/:id");

  assert.ok(idRoute >= 0, "the deal lookup is still there");

  for (const path of ["/api/admin/broker-deals/own-stock", "/api/admin/broker-deals/partner-stock"]) {
    const at = gets.indexOf(path);

    assert.ok(at >= 0, `${path} is mounted`);
    assert.ok(at < idRoute, `${path} is mounted before /:id, or /:id answers it`);
  }
});

const SALE = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "broker",
  stage: "negotiating",
  deal_number: 87,
  buyer_uuid: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
  buyer_record_id: "recBUYER000000001",
  buyer_company: "Genky Sneakers",
  buyer_country_code: "NL",
  buyer_vat_id: "",
  payment_status: "pending",
  shipping_status: "pending",
  bookkeeping_status: "not_invoiced"
};

const line = (extra = {}) => ({
  id: "22222222-2222-4222-8222-222222222222",
  sale_id: SALE.id,
  sku: "DV1748-601",
  size: "44",
  product_name: "Jordan 1 Retro High OG Chicago",
  vat_filter: "all",
  buyer_price: 180,
  payout: 150,
  status: "draft",
  offer_id: null,
  inventory_unit_record_id: null,
  created_at: "2026-10-02T09:00:00.000Z",
  ...extra
});

const offer = (extra = {}) => ({
  id: "33333333-3333-4333-8333-333333333333",
  external_sale_id: SALE.id,
  seller_id: "SE-00281",
  seller_record_id: "recCONSIGNOR1234",
  sku: "DV1748-601",
  size: "44",
  vat_type: "Margin",
  seller_price: 165,
  offer_price: 150,
  status: "open",
  created_at: "2026-10-02T10:00:00.000Z",
  ...extra
});

/*
 * The store, with Supabase and the portal replaced by what they would have
 * said. Every table is a list; a patch rewrites the rows it matches, which
 * is enough for `id=eq.` and `sale_id=eq.` - the only two shapes used.
 */
function shop({ sales = [SALE], lines = [], offers = [], pairs = [], partner_stock = [], kickz = null, bookPurchases = null, awaitFollowUp = true } = {}) {
  // Copied per row, not per list: a patch writes into the row object, and
  // a shared fixture would carry one test's deal into the next.
  const copy = (rows) => rows.map((row) => ({ ...row }));
  const tables = { external_sales: copy(sales), deal_lines: copy(lines), consignment_offers: copy(offers), external_sale_pairs: copy(pairs), partner_stock: copy(partner_stock), buyers: [] };
  const uploads = [];
  const sent = [];

  const match = (rows, query) => {
    let out = rows;

    for (const [key, value] of new URLSearchParams(query)) {
      if (key === "select" || key === "order" || key === "limit") continue;

      // PostgREST writes the operator into the value: `id=eq.<uuid>`,
      // `status=in.("a","b")`. The first dot is the separator.
      const [op, ...rest] = String(value).split(".");
      const wanted = rest.join(".").replace(/^\(|\)$/g, "").split(",").map((v) => v.replace(/"/g, ""));

      out = out.filter((row) => (
        op === "in" ? wanted.includes(String(row[key]))
        : op === "gt" ? Number(row[key]) > Number(wanted[0])
        : String(row[key]) === wanted[0]
      ));
    }

    return out;
  };

  const split = (path) => {
    const [table, query = ""] = String(path).split("?");
    return { table, query };
  };

  const db = {
    get: async (path) => {
      const { table, query } = split(path);
      return match(tables[table] || [], query);
    },
    insert: async (table, rows) => {
      const made = rows.map((row, i) => ({ id: `new-${table}-${(tables[table] || []).length + i}`, ...row }));
      tables[table] = [...(tables[table] || []), ...made];
      return made;
    },
    patch: async (path, fields) => {
      const { table, query } = split(path);
      const hit = match(tables[table] || [], query);
      for (const row of hit) Object.assign(row, fields);
      return hit;
    },
    upload: async (path, data, type) => {
      uploads.push({ path, type, bytes: String(data).length });
      return `https://storage.example/${path}`;
    },
    remove: async (path) => {
      const { table, query } = split(path);
      const hit = new Set(match(tables[table] || [], query));
      tables[table] = (tables[table] || []).filter((row) => !hit.has(row));
      return [];
    }
  };

  const written = [];

  const airtable = {
    async create(table, fields) {
      written.push({ table, id: "recNEWUNIT0000001", fields });
      return { id: "recNEWUNIT0000001", fields: { ...fields, "Item ID": "CS-009999" } };
    },
    async update(table, id, fields) {
      written.push({ table, id, fields });
      return { id, fields };
    },
    async select() {
      return { records: [] };
    },
    async byIds(table, ids) {
      if (table === "Sellers Database") return new Map(ids.map((id) => [id, { "Seller ID": "SE-00281", "Full Name": "Dario Bouman" }]));

      return new Map(ids.map((id) => [id, {
        "Item ID": "CS-001234",
        SKU: "DV1748-601",
        Size: "44",
        "Product Name": "Jordan 1 Retro High OG Chicago",
        "VAT Type": "Margin",
        "Final Purchase Price": 150,
        "Availability Status": "Available",
        Brand: "Jordan"
      }]));
    }
  };

  const store = createBrokerDealsStore({
    db,
    airtable,
    bookPurchases,
    awaitFollowUp,
    tellKickz: async (path, body) => {
      // A test that brought its own answers gets the first word.
      if (kickz) {
        const own = await kickz(path, body);
        if (own !== undefined) return own;
      }

      /*
       * Otherwise the buyer comes back with his Airtable row made - that
       * is what asking with_airtable does, and what the invoice guard
       * later insists on. Answered here rather than counted as a call,
       * because no test is about it.
       */
      if (path === "/api/internal/buyers/get") {
        return {
          ok: true,
          buyer: {
            id: body.id,
            buyer_number: 3,
            full_name: "Genky Sneakers",
            company_name: "Genky Sneakers B.V.",
            airtable_record_id: "recBUYER000000001",
            country_code: "NL"
          }
        };
      }

      sent.push({ path, body });
      return { ok: true, seller_id: "SE-00281", offered: 150, inventory_unit_record_id: "recUNIT0000000001", item_id: "CS-001234" };
    }
  });

  return { store, sent, tables, uploads, written };
}

/* ---------------- what a line is waiting on ---------------- */

test("a line that was never offered is the broker's own move", () => {
  const row = lineRow(line(), null);

  assert.equal(row.status, "draft");
  assert.equal(row.state, "Not offered yet");
  assert.equal(row.yours, true, "he still has to send it");
  assert.equal(row.offerable, true);
  assert.equal(row.due_at, null, "nothing is running out on a pair nobody was asked about");
});

test("once a round is out, the round says where the line stands", () => {
  const waiting = lineRow(line({ status: "offered", offer_id: offer().id }), offer());

  assert.equal(waiting.state, "Waiting for him");
  assert.equal(waiting.yours, false);
  assert.ok(waiting.due_at, "and the clock is running");

  const countered = lineRow(
    line({ status: "countered", offer_id: offer().id }),
    offer({ status: "store_pending", consignor_counter_price: 160, consignor_counter_at: "2026-10-02T12:00:00.000Z" })
  );

  assert.equal(countered.state, "He countered");
  assert.equal(countered.yours, true);
  assert.equal(countered.payout, 160, "his counter is what the pair would cost now");
  // Margin goods: the 20 between the two prices is taxed over the gap, so
  // 20 x 100/121 is what is kept. See netMargin.
  assert.equal(countered.margin, 16.53, "180 - 160, less the VAT on the gap");

  // And where the prices are already net of VAT, the gap IS the margin.
  const vatPair = lineRow(
    line({ status: "countered", offer_id: offer().id }),
    offer({ vat_type: "VAT0", status: "store_pending", consignor_counter_price: 160, consignor_counter_at: "2026-10-02T12:00:00.000Z" })
  );

  assert.equal(vatPair.margin, 20, "180 - 160");
});

test("agreed is the broker's move and nothing is booked", () => {
  const row = lineRow(
    line({ status: "agreed", offer_id: offer().id }),
    offer({ status: "partner_agreed", accepted_at: "2026-10-02T13:00:00.000Z" })
  );

  assert.equal(row.closable, true);
  assert.equal(row.done, false);
  assert.equal(row.inventory_unit_record_id, "", "no unit until he closes it");
});

/* ---------------- the deal as a whole ---------------- */

test("only bought pairs count as money", () => {
  const rows = [
    lineRow(line({ id: "a", buyer_price: 180, payout: 150 }), offer({ status: "accepted" })),
    lineRow(line({ id: "b", buyer_price: 200, payout: 170 }), offer({ status: "open" }))
  ];

  const deal = dealRow(SALE, rows);

  assert.equal(deal.pairs, 2);
  assert.equal(deal.bought, 1);
  assert.equal(deal.waiting, 1);
  assert.equal(deal.selling, 180, "the one that is still being haggled over is not revenue");
  assert.equal(deal.paying, 150);
  assert.equal(deal.deal_id, "EXTD-000087");
});

/* ---------------- making one ---------------- */

/*
 * invoicePlanFor refuses a deal whose buyer_record_id is empty, so a deal
 * made without one could never be invoiced - and that would only come out
 * weeks later, with the money already in.
 */
test("a new deal carries the buyer twice over, so it can be invoiced", async () => {
  const { store, tables } = shop({ sales: [] });

  const out = await store.create({ buyerId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", note: "two pairs" });

  const [sale] = tables.external_sales;

  assert.equal(sale.kind, "broker");
  assert.equal(sale.stage, "negotiating");
  assert.equal(sale.buyer_uuid, "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", "what the invoice reads");
  assert.equal(sale.buyer_record_id, "recBUYER000000001", "what the guard insists on");
  assert.equal(sale.buyer_id, "BU-00003");
  assert.equal(sale.bookkeeping_status, "not_invoiced", "nothing to invoice until a pair is bought");
  assert.equal(sale.total_selling_price, 0);
  assert.ok(out.id);
});

test("a pair cannot be added below what we would pay for it", async () => {
  const { store } = shop();

  await assert.rejects(
    store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "44", buyerPrice: 140, payout: 150 }),
    /does not cover/
  );
});

test("the refusal says it is a loss, so the screen can ask instead of stop", async () => {
  const { store } = shop();

  await assert.rejects(
    store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "44", buyerPrice: 140, payout: 150 }),
    (err) => err.code === "sells_at_a_loss" && err.status === 409
  );
});

/*
  Selling under cost is a real thing to want - a flawed pair, dead stock -
  and the block on it was absolute. It is refused once and goes through when
  it is meant, so a mistyped price still stops and a deliberate loss does
  not.
*/
test("a pair goes on below cost once the loss is meant", async () => {
  const { store, tables } = shop();

  const row = await store.addLine({
    saleId: SALE.id, sku: "dv1748-601", size: "44", buyerPrice: 140, payout: 150, allowLoss: true
  });

  assert.equal(row.buyer_price, 140);
  assert.equal(row.offered, 150);
  assert.equal(tables.deal_lines.length, 1);
});

// Breaking even is not a loss, and nobody meant to refuse it.
test("selling for exactly what it costs needs no confirming", async () => {
  const { store } = shop();

  const row = await store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "44", buyerPrice: 150, payout: 150 });

  assert.equal(row.buyer_price, 150);
});

test("a buyer price below the payout is refused, then taken when it is meant", async () => {
  const { store } = shop({
    lines: [line({ status: "offered", offer_id: offer().id })],
    offers: [offer()]
  });

  await assert.rejects(
    store.answer({ lineId: line().id, action: "price", buyerPrice: 140 }),
    (err) => err.code === "sells_at_a_loss"
  );

  const out = await store.answer({ lineId: line().id, action: "price", buyerPrice: 140, allowLoss: true });

  assert.equal(out.did, "priced");
});

test("a pair is added with both prices and nothing computed between them", async () => {
  const { store, tables } = shop();

  const row = await store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "44", buyerPrice: 180, payout: 150, vatFilter: "margin" });

  assert.equal(row.sku, "DV1748-601", "upper-cased, as the stock holds it");
  assert.equal(row.buyer_price, 180);
  assert.equal(row.offered, 150);
  assert.equal(tables.deal_lines.length, 1);
  assert.equal(tables.deal_lines[0].vat_filter, "margin");
});

test("three of a pair go on as three lines, one round each", async () => {
  const { store, tables } = shop();

  const row = await store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "44", buyerPrice: 180, payout: 150, quantity: 3 });

  assert.equal(row.added, 3);
  assert.equal(tables.deal_lines.length, 3);
  assert.ok(tables.deal_lines.every((l) => l.status === "draft" && l.payout === 150 && l.sku === "DV1748-601"));
  assert.equal(new Set(tables.deal_lines.map((l) => l.id)).size, 3, "each its own line");
});

test("a quantity that is not a whole number of pairs is refused", async () => {
  const { store, tables } = shop();

  for (const quantity of [0, -1, 1.5, 51, "x"]) {
    await assert.rejects(
      store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "44", buyerPrice: 180, payout: 150, quantity }),
      /How many/
    );
  }

  assert.equal(tables.deal_lines.length, 0);
});

// EXTD-000197: an equal ask sent half the deal to the wrong consignor.
test("a pair can be meant for one consignor, and only if he holds enough", async () => {
  const { store, tables } = shop();

  tables.consignment_inventory = [
    { id: "ci-1", seller_id: "SE-00633", sku: "DV1748-601", size: "44", quantity: 2 },
    { id: "ci-2", seller_id: "SE-00652", sku: "DV1748-601", size: "44", quantity: 9 }
  ];

  const row = await store.addLine({
    saleId: SALE.id, sku: "dv1748-601", size: "44", buyerPrice: 180, payout: 150, quantity: 2, sellerId: "se-00633"
  });

  assert.equal(row.chosen_seller_id, "SE-00633");
  assert.ok(tables.deal_lines.every((l) => l.preferred_seller_id === "SE-00633"));

  await assert.rejects(
    store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "44", payout: 150, quantity: 3, sellerId: "SE-00633" }),
    /only has 2/
  );

  await assert.rejects(
    store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "43", payout: 150, sellerId: "SE-00633" }),
    /is not holding/
  );

  await assert.rejects(
    store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "44", payout: 150, sellerId: "Tomas" }),
    /not a Seller ID/
  );

  assert.equal(tables.deal_lines.length, 2);
});

test("leaving the consignor open writes no choice on the line", async () => {
  const { store, tables } = shop();

  const row = await store.addLine({ saleId: SALE.id, sku: "dv1748-601", size: "44", buyerPrice: 180, payout: 150 });

  assert.equal(row.chosen_seller_id, "");
  assert.equal("preferred_seller_id" in tables.deal_lines[0], false);
});

test("a pair that is already out with a consignor is dropped, not deleted", async () => {
  const { store } = shop({
    lines: [line({ status: "offered", offer_id: offer().id })],
    offers: [offer()]
  });

  await assert.rejects(store.removeLine(line().id), /Drop it instead/);
});

test("a line left on a round that is already over can still be removed", async () => {
  const { store, tables } = shop({
    lines: [line({ status: "offered", offer_id: offer().id })],
    offers: [offer({ status: "denied" })]
  });

  await store.removeLine(line().id);

  assert.equal(tables.deal_lines.length, 0);
});

/* ---------------- the round ---------------- */

test("submitting offers every draft line and reports per pair", async () => {
  const { store, sent } = shop({
    lines: [line({ id: "l1" }), line({ id: "l2", sku: "IE7495", size: "42" }), line({ id: "l3", status: "agreed", offer_id: offer().id })],
    offers: [offer({ status: "partner_agreed" })]
  });

  const out = await store.submit(SALE.id);

  assert.equal(out.sent, 2, "the one that is already agreed is left alone");
  assert.deepEqual(sent.map((call) => call.path), [
    "/api/internal/broker/offer",
    "/api/internal/broker/offer"
  ]);
  assert.deepEqual(sent.map((call) => call.body.deal_line_id), ["l1", "l2"]);
});

test("the buyer price can still move while the consignor is deciding", async () => {
  const { store, tables } = shop({
    lines: [line({ status: "offered", offer_id: offer().id })],
    offers: [offer()]
  });

  await store.answer({ lineId: line().id, action: "price", buyerPrice: 175 });

  assert.equal(tables.deal_lines[0].buyer_price, 175);
});

test("a buyer price that no longer covers the payout is refused", async () => {
  const { store } = shop({
    lines: [line({ status: "countered", offer_id: offer().id })],
    offers: [offer({ status: "store_pending", consignor_counter_price: 170 })]
  });

  await assert.rejects(
    store.answer({ lineId: line().id, action: "price", buyerPrice: 165 }),
    /does not cover the 170/
  );
});

test("countering takes whole euros only, and is not sent otherwise", async () => {
  const { store, sent } = shop({
    lines: [line({ status: "countered", offer_id: offer().id })],
    offers: [offer({ status: "store_pending", consignor_counter_price: 160 })]
  });

  await assert.rejects(store.answer({ lineId: line().id, action: "counter", price: 157.5 }), /whole number/);
  assert.deepEqual(sent, []);

  const out = await store.answer({ lineId: line().id, action: "counter", price: 157 });

  assert.equal(out.did, "countered");
  assert.match(sent[0].path, /store-counter$/);
  assert.deepEqual(sent[0].body, { price: 157 });
});

test("locking needs a buyer price, and takes the pair out of the market", async () => {
  const { store, sent, tables } = shop({
    lines: [line({ status: "agreed", offer_id: offer().id, buyer_price: null })],
    offers: [offer({ status: "partner_agreed", accepted_at: "2026-10-02T13:00:00.000Z" })]
  });

  await assert.rejects(store.answer({ lineId: line().id, action: "finalize" }), /What does the buyer pay/);
  assert.deepEqual(sent, []);

  const out = await store.answer({ lineId: line().id, action: "finalize", buyerPrice: 180 });

  assert.equal(out.did, "locked");
  assert.equal(sent[0].path, "/api/internal/broker/lock");
  assert.deepEqual(sent[0].body, { deal_line_id: line().id, buyer_price: 180 });

  // Nothing is bought here. The pair is off his stock, which the portal
  // does, and that is all that happened.
  assert.deepEqual(tables.external_sale_pairs, [], "no sale line yet");
});

/*
 * A deal with one of five pairs locked is not a deal yet. Letting it turn
 * into a sale by itself would put it in Pending, where it can be invoiced
 * and paid, while four pairs are still being haggled over.
 */
/*
  Closing the deal is its own guard, and the one the broker actually hits:
  the pair is on the draft already, so this is where a loss shows up.
*/
test("closing below the payout is refused as a loss, then taken when it is meant", async () => {
  const { store, sent } = shop({
    lines: [line({ status: "agreed", offer_id: offer().id, buyer_price: null })],
    offers: [offer({ status: "partner_agreed", accepted_at: "2026-10-02T13:00:00.000Z" })]
  });

  await assert.rejects(
    store.answer({ lineId: line().id, action: "finalize", buyerPrice: 57.5 }),
    (err) => err.code === "sells_at_a_loss"
  );

  assert.deepEqual(sent, [], "nothing is locked while it is still a question");

  const out = await store.answer({ lineId: line().id, action: "finalize", buyerPrice: 57.5, allowLoss: true });

  assert.equal(out.did, "locked");
  assert.equal(sent[0].body.buyer_price, 57.5);

  // The portal holds the same rule, so it is told as well - without this it
  // refuses the lock after this side has already agreed to the loss.
  assert.equal(sent[0].body.allow_loss, true);
});

test("locking a pair books nothing at all", async () => {
  const { store, tables } = shop({
    lines: [line({ status: "agreed", offer_id: offer().id })],
    offers: [offer({ status: "partner_agreed" })]
  });

  await store.answer({ lineId: line().id, action: "finalize", buyerPrice: 180 });

  assert.equal(tables.external_sales[0].stage, "negotiating", "the broker decides when it is a deal");
  assert.equal(tables.external_sales[0].bookkeeping_status, "not_invoiced");
  assert.deepEqual(tables.external_sale_pairs, [], "and there is nothing to unwind if the buyer walks");
});

/*
 * The pair is his, nobody else can sell it, and the purchase is the last
 * thing to happen - at the end, for all of them at once.
 */
test("confirming buys every locked pair", async () => {
  const { store, tables, sent } = shop({
    lines: [
      line({ id: "l1", status: "locked", offer_id: "o1", buyer_price: 180 }),
      line({ id: "l2", status: "locked", offer_id: "o2", buyer_price: 210 })
    ],
    offers: [
      offer({ id: "o1", status: "partner_agreed" }),
      offer({ id: "o2", status: "partner_agreed" })
    ]
  });

  const out = await store.confirmDeal(SALE.id);

  assert.equal(out.pairs, 2);
  assert.equal(out.dropped, 0, "nothing was still running");

  const buys = sent.filter((call) => call.path === "/api/internal/broker/finalize");
  assert.equal(buys.length, 2, "one purchase per pair");
  assert.deepEqual(buys[0].body, { deal_line_id: "l1", buyer_price: 180 });

  assert.equal(tables.external_sale_pairs.length, 2);
  assert.equal(tables.external_sales[0].stage, "open");
  assert.equal(tables.external_sales[0].bookkeeping_status, "to_invoice");
});

/*
 * One pair refused - a buyer price that no longer covers the payout, say -
 * must not leave half a deal invoiceable. The ones that did go through
 * stay bought, so fixing the number and confirming again carries on.
 */
test("confirming books what the deal bought", async () => {
  const asked = [];

  const { store } = shop({
    lines: [
      line({ id: "l1", status: "locked", source: "own", offer_id: null, inventory_unit_record_id: "recUNIT0000000001", buyer_price: 220, payout: 150 })
    ],
    offers: [],
    bookPurchases: async (id) => { asked.push(id); return { booked: ["CS-001: booked"], failed: [] }; }
  });

  const out = await store.confirmDeal(SALE.id);

  assert.deepEqual(asked, [SALE.id], "the books are told once, for the deal");
  assert.equal(out.booked, 1);
});

/*
  A pair off our own shelf is not coming in from anybody.

  It used to be written down as "Allocated" like a consignment pair, and
  the panel reads that as "somebody else posts this one" - so a deal whose
  every pair carried it lost Add parcel, with one of ours still to box
  (EXTD-000134, 19-10-2026).
*/
test("our own pair is not written down as coming in from a consignor", async () => {
  const { store, tables } = shop({
    lines: [
      line({ id: "l1", status: "locked", source: "own", offer_id: null, inventory_unit_record_id: "recUNIT0000000001", buyer_price: 220, payout: 150 })
    ],
    offers: []
  });

  await store.confirmDeal(SALE.id);

  const [pair] = tables.external_sale_pairs;

  assert.ok(pair, "the pair is on the sale");
  assert.equal(pair.consignor_fulfillment_status, undefined, "nobody is holding it for us");
  assert.equal(pair.consignor_shipping_status, undefined, "and nobody is posting it");
});

/*
 * Rompslomp being down must not leave a confirmed deal half made: the sale
 * is real either way, and the health page carries what is unbooked.
 */
test("a refused booking does not hold the confirmation", async () => {
  const { store, tables } = shop({
    lines: [line({ id: "l1", status: "locked", source: "own", offer_id: null, inventory_unit_record_id: "recUNIT0000000001", buyer_price: 220, payout: 150 })],
    offers: [],
    bookPurchases: async () => { throw new Error("Rompslomp is not answering."); }
  });

  const out = await store.confirmDeal(SALE.id);

  assert.equal(out.pairs, 1);
  assert.equal(out.booked, 0);
  assert.equal(tables.external_sales[0].stage, "open", "the deal still stands");
});

/*
 * The Admin moves on once the deal stands; telling the consignors and the
 * books come after. EXTD-000195 (01-12-2026) waited 31 seconds for them.
 */
test("confirming answers before the consignors are told and the books are done", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const asked = [];

  const { store, tables, sent } = shop({
    awaitFollowUp: false,
    lines: [line({ id: "l1", status: "locked", source: "own", offer_id: null, inventory_unit_record_id: "recUNIT0000000001", buyer_price: 220, payout: 150 })],
    offers: [],
    bookPurchases: async (id) => { await gate; asked.push(id); return { booked: ["CS-001: booked"], failed: [] }; }
  });

  const out = await store.confirmDeal(SALE.id);

  assert.equal(out.pairs, 1);
  assert.equal(out.follow_up, "background");
  assert.equal(tables.external_sales[0].stage, "open", "the deal stands before the follow-up is done");
  assert.deepEqual(asked, [], "the books were not waited on");

  release();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.deepEqual(asked, [SALE.id], "and are still done afterwards");
  assert.ok(sent.some((call) => call.path === "/api/internal/broker/deal-confirmed"), "the consignors are told");
});

test("a pair that cannot be bought holds the whole confirmation", async () => {
  const { store, tables } = shop({
    lines: [
      line({ id: "l1", status: "locked", offer_id: "o1", buyer_price: 180 }),
      line({ id: "l2", status: "locked", offer_id: "o2", buyer_price: 210 })
    ],
    offers: [
      offer({ id: "o1", status: "partner_agreed" }),
      offer({ id: "o2", status: "partner_agreed" })
    ],
    kickz: async (path, body) => {
      if (path === "/api/internal/broker/finalize" && body.deal_line_id === "l2") {
        throw new Error("210 does not cover the 220 going to SE-00281.");
      }

      return { ok: true, inventory_unit_record_id: "recUNIT0000000001", item_id: "CS-001234" };
    }
  });

  await assert.rejects(store.confirmDeal(SALE.id), /not confirmed/);

  assert.equal(tables.external_sales[0].stage, "negotiating", "still a negotiation");
  assert.equal(tables.external_sale_pairs.length, 1, "and the one that did go through stays bought");
});

test("confirming draws the line: what is bought becomes the sale", async () => {
  const { store, tables, sent } = shop({
    lines: [
      line({ id: "l1", status: "confirmed", offer_id: "o1", inventory_unit_record_id: "recUNIT0000000001" }),
      line({ id: "l2", status: "offered", offer_id: "o2" }),
      line({ id: "l3", status: "draft", offer_id: null })
    ],
    offers: [
      offer({ id: "o1", status: "accepted" }),
      offer({ id: "o2", status: "open" })
    ],
    pairs: [{ id: "p1", sale_id: SALE.id, selling_price: 180, cancelled_at: null }]
  });

  const out = await store.confirmDeal(SALE.id);

  assert.equal(out.pairs, 1, "one pair bought");
  assert.equal(out.dropped, 2, "the one still out and the one never offered");

  // The round that was out is dropped through the portal, so the consignor
  // hears about it on the same terms as any other drop - and everyone who
  // did sell into the deal is told it closed.
  assert.deepEqual(sent.map((call) => call.path), [
    "/api/internal/partner-deal/discard",
    "/api/internal/broker/deal-confirmed"
  ]);
  assert.deepEqual(sent[0].body, { offer_id: "o2" });

  assert.equal(tables.deal_lines.find((l) => l.id === "l2").status, "cancelled");
  assert.equal(tables.deal_lines.find((l) => l.id === "l3").status, "cancelled");

  assert.equal(tables.external_sales[0].stage, "open");
  assert.equal(tables.external_sales[0].bookkeeping_status, "to_invoice");
  assert.equal(tables.external_sales[0].total_selling_price, 180);
  // The sale happened the day it was confirmed, not the day the haggling
  // started - and that is the date the invoice carries.
  assert.equal(tables.external_sales[0].sale_date, new Date().toISOString().slice(0, 10));
});

test("a deal with nothing confirmed cannot be confirmed", async () => {
  const { store, sent } = shop({
    lines: [line({ status: "offered", offer_id: offer().id })],
    offers: [offer()]
  });

  await assert.rejects(store.confirmDeal(SALE.id), /Nothing has been confirmed/);
  assert.deepEqual(sent, [], "and nobody is dropped over it");
});

test("a pair halfway through being bought holds the confirmation", async () => {
  const { store } = shop({
    lines: [
      line({ id: "l1", status: "confirmed", offer_id: "o1" }),
      line({ id: "l2", status: "agreed", offer_id: "o2" })
    ],
    offers: [offer({ id: "o1", status: "accepted" }), offer({ id: "o2", status: "processing" })],
    pairs: [{ id: "p1", sale_id: SALE.id, selling_price: 180, cancelled_at: null }]
  });

  await assert.rejects(store.confirmDeal(SALE.id), /being bought right now/);
});

test("a deal that is not a broker's own is refused outright", async () => {
  const { store } = shop({ sales: [{ ...SALE, kind: "direct" }] });

  await assert.rejects(store.get(SALE.id), /not a broker deal/);
});

/* ---------------- the clock ---------------- */

test("extending writes the new time on the round and tells nobody", async () => {
  const { store, sent, tables } = shop({
    lines: [line({ status: "offered", offer_id: offer().id })],
    offers: [offer()]
  });

  const out = await store.answer({ lineId: line().id, action: "extend" });

  assert.equal(out.did, "extended");
  assert.ok(tables.consignment_offers[0].extended_until);
  assert.deepEqual(sent, [], "a consignor hears nothing about being given more time");
});

test("there is nothing to drop on a pair that was never offered", async () => {
  const { store } = shop({ lines: [line()] });

  await assert.rejects(store.answer({ lineId: line().id, action: "discard" }), /Nothing has been offered/);
});

test("every state says who is holding it up", () => {
  for (const [name, state] of Object.entries(LINE_STATES)) {
    assert.equal(typeof state.say, "string", name);
    assert.ok(state.say.length, name);
  }

  assert.equal(LINE_STATES.accepted.done, true);
  assert.equal(LINE_STATES.open.yours, false);
  assert.equal(LINE_STATES.store_pending.yours, true);
});


/* ---------------- getting the pairs off the shelves ---------------- */

/*
 * Three pairs from one consignor are ONE parcel on ONE label. Three labels
 * would mean three boxes in the post - his money and our pair arriving
 * late - so the grouping is the point of this whole step.
 */
const bought = (id, sku, size) => line({
  id,
  sku,
  size,
  status: "confirmed",
  offer_id: `o-${id}`,
  inventory_unit_record_id: `recUNIT000000000${id}`
});

const soldOffer = (id, seller) => offer({ id: `o-${id}`, status: "accepted", seller_record_id: seller, seller_id: seller === "recCONSIGNOR1234" ? "SE-00281" : "SE-00999" });

function shipShop() {
  return shop({
    sales: [{ ...SALE, stage: "open", deal_number: 87 }],
    lines: [
      bought("1", "DV1748-601", "44"),
      bought("2", "DV1748-601", "45"),
      bought("3", "IE7495", "42")
    ],
    offers: [
      soldOffer("1", "recCONSIGNOR1234"),
      soldOffer("2", "recCONSIGNOR1234"),
      soldOffer("3", "recCONSIGNOR9999")
    ],
    pairs: [
      { id: "p1", sale_id: SALE.id, inventory_unit_record_id: "recUNIT0000000001", item_id: "CS-001", cancelled_at: null },
      { id: "p2", sale_id: SALE.id, inventory_unit_record_id: "recUNIT0000000002", item_id: "CS-002", cancelled_at: null },
      { id: "p3", sale_id: SALE.id, inventory_unit_record_id: "recUNIT0000000003", item_id: "CS-003", cancelled_at: null }
    ]
  });
}

test("what is still to come in is grouped per consignor, not per pair", async () => {
  const { store } = shipShop();

  const { groups } = await store.shipments(SALE.id);

  assert.equal(groups.length, 2, "two consignors, not three pairs");

  const big = groups.find((g) => g.seller_record_id === "recCONSIGNOR1234");
  assert.equal(big.pairs.length, 2);
  assert.deepEqual(big.pairs.map((p) => p.size), ["44", "45"]);
});

test("one label goes on every pair of that consignor, and he is told once", async () => {
  const { store, tables, uploads, sent } = shipShop();

  const out = await store.shipConsignor({
    saleId: SALE.id,
    sellerRecordId: "recCONSIGNOR1234",
    label: { name: "label.pdf", type: "application/pdf", data: "JVBERi0=" },
    tracking: "3SABCD1234567"
  });

  assert.equal(out.pairs, 2);
  assert.match(out.shipment_group, /^SHIP-000087-/);

  assert.equal(uploads.length, 1, "one label, not one per pair");
  assert.match(uploads[0].path, /^broker-labels\/EXTD-000087\//);

  const touched = tables.external_sale_pairs.filter((p) => p.shipment_group === out.shipment_group);
  assert.equal(touched.length, 2);

  for (const pair of touched) {
    assert.equal(pair.consignor_fulfillment_status, "Ready to Ship");
    assert.equal(pair.consignor_tracking_url, "3SABCD1234567");
    assert.match(pair.consignor_label_url, /^https:\/\/storage\.example\//);
  }

  // The third pair belongs to someone else and must not have moved.
  const other = tables.external_sale_pairs.find((p) => p.id === "p3");
  assert.equal(other.consignor_fulfillment_status, undefined);

  const notice = sent.find((call) => call.path === "/api/internal/broker/label-ready");
  assert.ok(notice, "and he hears about it");
  assert.equal(notice.body.pairs.length, 2, "with both pairs named, so he packs one box");
  assert.equal(notice.body.seller_record_id, "recCONSIGNOR1234");
});

test("a label needs a tracking number, and nothing is written without one", async () => {
  const { store, tables, uploads } = shipShop();

  await assert.rejects(
    store.shipConsignor({ saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234", labelUrl: "https://x/label.pdf" }),
    /tracking number/
  );

  assert.deepEqual(uploads, []);
  assert.ok(tables.external_sale_pairs.every((p) => !p.shipment_group));
});

/*
 * One parcel is the habit, not the rule. A buyer can want two pairs at two
 * addresses, and then the same consignor sends two boxes.
 */
test("a consignor can be given one label per pair", async () => {
  const { store, tables } = shipShop();

  const first = await store.shipConsignor({
    saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234", pairIds: ["p1"],
    labelUrl: "https://x/one.pdf", tracking: "3SONE"
  });

  assert.equal(first.pairs, 1, "only the pair he picked");

  // The other one is still waiting, and knows nothing about that label.
  const waiting = tables.external_sale_pairs.find((pair) => pair.id === "p2");
  assert.ok(!waiting.shipment_group);
  assert.ok(!waiting.consignor_label_url);

  const second = await store.shipConsignor({
    saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234", pairIds: ["p2"],
    labelUrl: "https://x/two.pdf", tracking: "3STWO"
  });

  assert.equal(second.pairs, 1);

  // Each box is a shipment of the sale, which is what Aftership follows and
  // what the deal reads its own shipping status from.
  assert.equal(tables.shipments.length, 2, "two boxes, two shipments");
  assert.equal(tables.external_sales[0].shipping_status, "ready_to_ship");
  assert.notEqual(second.shipment_group, first.shipment_group, "two boxes, two names");

  // And each is marked shipped on its own.
  await store.markShipped({ saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234", shipmentGroup: first.shipment_group });

  assert.equal(tables.external_sale_pairs.find((pair) => pair.id === "p1").consignor_shipping_status, "Shipped");
  assert.notEqual(tables.external_sale_pairs.find((pair) => pair.id === "p2").consignor_shipping_status, "Shipped");
});

test("a tracking number is used once, on any deal", async () => {
  const { store } = shipShop();

  await store.shipConsignor({
    saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234", pairIds: ["p1"],
    labelUrl: "https://x/one.pdf", tracking: "3SSAME"
  });

  await assert.rejects(
    store.shipConsignor({
      saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234", pairIds: ["p2"],
      labelUrl: "https://x/two.pdf", tracking: "3SSAME"
    }),
    /already on a parcel/
  );
});

/*
 * Two consignors in one box is not a thing: each man packs his own, and a
 * label only ever covers what he is holding.
 */
test("a label only covers the pairs of the consignor it is for", async () => {
  const { store } = shipShop();

  await assert.rejects(
    store.shipConsignor({
      saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234", pairIds: ["p3"],
      labelUrl: "https://x/one.pdf", tracking: "3SOTHER"
    }),
    /none of those pairs is his/i
  );
});

test("the same label cannot be sent twice", async () => {
  const { store } = shipShop();

  await store.shipConsignor({
    saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234",
    labelUrl: "https://x/label.pdf", tracking: "3SABCD1234567"
  });

  await assert.rejects(
    store.shipConsignor({
      saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234",
      labelUrl: "https://x/label.pdf", tracking: "3SABCD1234567"
    }),
    /already has a label/
  );
});

test("shipped is marked for the whole parcel, and only once it has a label", async () => {
  const { store, tables } = shipShop();

  await assert.rejects(
    store.markShipped({ saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234" }),
    /no label yet/
  );

  await store.shipConsignor({
    saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234",
    labelUrl: "https://x/label.pdf", tracking: "3SABCD1234567"
  });

  const out = await store.markShipped({ saleId: SALE.id, sellerRecordId: "recCONSIGNOR1234" });

  assert.equal(out.pairs, 2);
  assert.equal(tables.external_sale_pairs.filter((p) => p.consignor_shipping_status === "Shipped").length, 2);
});


/* ---------------- a deal that begins on a name ---------------- */

/*
 * The invoice address of someone new arrives once the deal is struck - that
 * is simply when people hand it over. Demanding it up front would mean no
 * deal could be started with a buyer we have not sold to before.
 */
test("a deal can begin on a name alone", async () => {
  const { store, tables } = shop({ sales: [] });

  await store.create({ buyerName: "Mike from Antwerp" });

  const [sale] = tables.external_sales;

  assert.equal(sale.buyer_name, "Mike from Antwerp");
  assert.equal(sale.buyer_uuid, null, "nobody in the system yet");
  assert.equal(sale.stage, "negotiating");
});

test("the route hands the typed name on", async () => {
  const { store, tables } = shop({ sales: [] });
  const call = routes(store);

  await call("POST", "/api/admin/broker-deals", { buyer_name: "KrouKrouKrou", note: "Test" });

  assert.equal(tables.external_sales[0]?.buyer_name, "KrouKrouKrou");
});

test("a deal needs a who, even if only a name", async () => {
  const { store } = shop({ sales: [] });

  await assert.rejects(store.create({}), /Who is the buyer/);
});

/*
 * Confirming is the moment it becomes a sale: invoiced, paid and shipped,
 * all three reading the buyer off this row. A name is not enough there.
 */
test("a deal on a name alone cannot be confirmed", async () => {
  const { store } = shop({
    sales: [{ ...SALE, buyer_uuid: null, buyer_record_id: null, buyer_name: "Mike from Antwerp" }],
    lines: [line({ status: "confirmed", offer_id: "o1", inventory_unit_record_id: "recUNIT0000000001" })],
    offers: [offer({ id: "o1", status: "accepted" })],
    pairs: [{ id: "p1", sale_id: SALE.id, selling_price: 180, cancelled_at: null }]
  });

  const { deal } = await store.get(SALE.id);

  assert.equal(deal.needs_buyer, true);
  assert.equal(deal.confirmable, false, "the button says so before he clicks it");

  await assert.rejects(store.confirmDeal(SALE.id), /still running on the name "Mike from Antwerp"/);
});

/* ---------------- a pair of our own ---------------- */

/*
 * There is nobody to ask: the pair is already ours. So it goes on the deal
 * locked, reserved in Airtable, and nothing is bought until the deal is.
 */
test("a pair of our own goes on locked and is reserved", async () => {
  const { store, tables, written, sent } = shop({ lines: [] });

  const row = await store.addOwnLine({
    saleId: SALE.id,
    unitRecordId: "recUNIT0000000001",
    buyerPrice: 220
  });

  assert.equal(row.status, "locked");
  assert.equal(row.source, "own");
  assert.equal(row.payout, 150, "what it cost us, off the unit");

  assert.deepEqual(sent, [], "nobody is asked anything");
  assert.equal(written[0].fields["Availability Status"], "Reserved");

  const [line] = tables.deal_lines;
  assert.equal(line.inventory_unit_record_id, "recUNIT0000000001");
});

test("a buyer price under our own cost is refused", async () => {
  const { store } = shop({ lines: [] });

  await assert.rejects(
    store.addOwnLine({ saleId: SALE.id, unitRecordId: "recUNIT0000000001", buyerPrice: 120 }),
    /does not cover/
  );
});

test("confirming a deal of our own stock buys nothing", async () => {
  const { store, tables, sent } = shop({
    lines: [line({
      id: "l1", status: "locked", source: "own", offer_id: null,
      inventory_unit_record_id: "recUNIT0000000001", buyer_price: 220, payout: 150
    })],
    offers: []
  });

  const out = await store.confirmDeal(SALE.id);

  assert.equal(out.pairs, 1);
  assert.equal(sent.filter((call) => call.path.includes("finalize")).length, 0, "nothing is purchased");

  const [pair] = tables.external_sale_pairs;
  assert.equal(pair.inventory_unit_record_id, "recUNIT0000000001");
  assert.equal(pair.selling_price, 220);
  assert.equal(tables.external_sales[0].stage, "open");
});

/* ---------------- a partner's pair ---------------- */

const PARTNER = {
  id: "77777777-7777-4777-8777-777777777777",
  sku: "DV1748-601",
  size: "44",
  product_name: "Jordan 1 Retro High OG Chicago",
  vat_type: "Margin",
  partner_price: 140,
  seller_id: "SE-00781",
  seller_record_id: "recPARTNER123456",
  status: "in_stock",
  mode: "both"
};

/*
 * His pair is on our shelf but has no Inventory Unit - that is made the
 * moment it is sold. So it is claimed when it goes on the deal and only
 * becomes a unit when the deal is confirmed.
 */
test("a partner pair is claimed the moment it goes on a deal", async () => {
  const { store, tables } = shop({ lines: [], partner_stock: [PARTNER] });

  const row = await store.addPartnerLine({
    saleId: SALE.id,
    partnerStockId: PARTNER.id,
    buyerPrice: 200
  });

  assert.equal(row.status, "locked");
  assert.equal(row.payout, 140, "what the partner gets");
  assert.equal(tables.partner_stock[0].status, "reserved", "off the shelf for every other deal");
});

test("two deals cannot claim the same partner pair", async () => {
  const { store } = shop({ lines: [], partner_stock: [PARTNER] });

  await store.addPartnerLine({ saleId: SALE.id, partnerStockId: PARTNER.id, buyerPrice: 200 });

  await assert.rejects(
    store.addPartnerLine({ saleId: SALE.id, partnerStockId: PARTNER.id, buyerPrice: 200 }),
    /just taken/
  );
});

test("confirming makes the unit for a partner pair and sells his row", async () => {
  const { store, tables, written } = shop({
    lines: [line({
      id: "l1", status: "locked", source: "partner", offer_id: null,
      partner_stock_id: PARTNER.id, buyer_price: 200, payout: 140
    })],
    offers: [],
    partner_stock: [{ ...PARTNER, status: "reserved" }]
  });

  const out = await store.confirmDeal(SALE.id);

  assert.equal(out.pairs, 1);

  const made = written.find((call) => call.id === "recNEWUNIT0000001");
  assert.equal(made.fields["Type"], "Partner Consignment");
  assert.equal(made.fields["Purchase Price"], 140);
  assert.equal(made.fields["Payment Status"], "To Pay", "he is owed for it");
  assert.equal(made.fields["Availability Status"], "Sold");

  assert.equal(tables.partner_stock[0].status, "sold");
  assert.equal(tables.external_sale_pairs.length, 1);
});

/* ---------------- settling for his earlier price ---------------- */

/*
 * The broker countered under what the consignor asked and heard nothing
 * back. Without a way back to that number his only moves are waiting and
 * walking, and the few euros between them are worth less than the pair.
 */
const COUNTER_ROUND = offer({
  id: "44444444-4444-4444-8444-444444444444",
  status: "open",
  offer_price: 185,
  is_counter_offer: true,
  store_counter_price: 185,
  previous_offer_id: "33333333-3333-4333-8333-333333333333"
});

const HIS_ROUND = offer({ status: "closed", consignor_counter_price: 190 });

test("his earlier price is on the line while our counter is out", () => {
  const row = lineRow(
    line({ status: "offered", offer_id: COUNTER_ROUND.id }),
    COUNTER_ROUND,
    HIS_ROUND
  );

  assert.equal(row.fallback, 190);
  assert.equal(row.offered, 185, "what we put to him");
});

test("once he has answered, there is nothing to fall back on", () => {
  const answered = { ...COUNTER_ROUND, status: "store_pending", consignor_counter_price: 188 };

  const row = lineRow(line({ status: "countered", offer_id: answered.id }), answered, HIS_ROUND);

  assert.equal(row.fallback, null, "his 190 is a price he has moved on from");
});

test("falling back asks the portal to take his own number", async () => {
  const asked = [];

  const { store } = shop({
    lines: [line({ status: "offered", offer_id: COUNTER_ROUND.id })],
    offers: [COUNTER_ROUND, HIS_ROUND],
    kickz: async (path, body) => {
      asked.push([path, body]);
      return { ok: true, seller_id: "SE-00281", payout: 190 };
    }
  });

  const out = await store.answer({ lineId: COUNTER_ROUND.previous_offer_id ? "22222222-2222-4222-8222-222222222222" : "", action: "fallback" });

  assert.equal(out.did, "fellback");
  assert.equal(out.payout, 190);
  assert.deepEqual(asked[0][0], "/api/internal/broker/accept-previous");
});

test("there is nothing to fall back on if we never countered", async () => {
  const { store } = shop({
    lines: [line({ status: "offered", offer_id: "33333333-3333-4333-8333-333333333333" })],
    offers: [offer()]
  });

  await assert.rejects(
    store.answer({ lineId: "22222222-2222-4222-8222-222222222222", action: "fallback" }),
    /no earlier price/
  );
});

test("the buyer can be put on afterwards, and then it confirms", async () => {
  const { store, tables } = shop({
    sales: [{ ...SALE, buyer_uuid: null, buyer_record_id: null, buyer_name: "Mike from Antwerp" }],
    lines: [line({ status: "confirmed", offer_id: "o1", inventory_unit_record_id: "recUNIT0000000001" })],
    offers: [offer({ id: "o1", status: "accepted" })],
    pairs: [{ id: "p1", sale_id: SALE.id, selling_price: 180, cancelled_at: null }]
  });

  await store.attachBuyer({ saleId: SALE.id, buyerId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa" });

  assert.equal(tables.external_sales[0].buyer_uuid, "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa");
  assert.equal(tables.external_sales[0].buyer_record_id, "recBUYER000000001", "and what the invoice guard wants");

  const out = await store.confirmDeal(SALE.id);

  assert.equal(out.pairs, 1);
  assert.equal(tables.external_sales[0].stage, "open");
});

/*
 * A reply shaped right but empty would otherwise be written onto the sale
 * as a buyer with no id: the deal would read as having one, and nothing
 * could be invoiced to it.
 */
test("a buyer who comes back without an id is not a buyer", async () => {
  const { store } = shop({
    sales: [{ ...SALE, buyer_uuid: null, buyer_record_id: null, buyer_name: "Mike" }],
    kickz: async (path) => (path === "/api/internal/buyers/get" ? { ok: true, buyer: {} } : { ok: true })
  });

  await assert.rejects(
    store.attachBuyer({ saleId: SALE.id, buyerId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa" }),
    /does not exist/
  );
});

test("an invoiced deal does not change hands", async () => {
  const { store } = shop({ sales: [{ ...SALE, bookkeeping_status: "invoiced" }] });

  await assert.rejects(
    store.attachBuyer({ saleId: SALE.id, buyerId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa" }),
    /already invoiced/
  );
});

/* ---------------- throwing a draft away ---------------- */

test("the draft list is what is still being made, not every broker deal ever", () => {
  const nog = dealRow({ ...SALE, stage: "negotiating" }, []);
  const klaar = dealRow({ ...SALE, stage: "open" }, []);

  assert.equal(VIEWS.drafts(nog), true);
  assert.equal(VIEWS.drafts(klaar), false, "a confirmed deal is an outbound, not a draft");
  assert.equal(VIEWS.all(klaar), true, "and it is still in All");
});

test("deleting a draft puts our own pair back on the shelf", async () => {
  const { store, tables } = shop({
    lines: [{
      id: "line-1", sale_id: SALE.id, status: "locked", source: "own",
      sku: "DV1748-601", size: "44", product_name: "Jordan 1 Retro High OG Chicago",
      inventory_unit_record_id: "recUNIT0000000001", payout: 150, selling_price: 200
    }]
  });

  const out = await store.removeDeal(SALE.id);

  assert.equal(out.ok, true);
  assert.equal(out.lines, 1);
  assert.equal(tables.external_sales.length, 0, "the deal is gone");
});

test("a deal that was confirmed is not a draft and is not deleted", async () => {
  const { store, tables } = shop({ sales: [{ ...SALE, stage: "open" }] });

  await assert.rejects(() => store.removeDeal(SALE.id), /not a draft/);
  assert.equal(tables.external_sales.length, 1, "still there");
});

test("a pair that is out with a consignor has to be dropped first", async () => {
  const { store, tables } = shop({
    lines: [{
      id: "line-1", sale_id: SALE.id, status: "offered", source: "consignment",
      sku: "DV1748-601", size: "44", seller_id: "SE-00281", payout: 150
    }]
  });

  await assert.rejects(() => store.removeDeal(SALE.id), /still out with a consignor/);
  assert.equal(tables.external_sales.length, 1, "nothing was deleted");
});

/*
 * The harness mounted the routes without an audit, so a call in the wrong
 * shape was skipped here and threw in production: "audit is not a
 * function". One that records is the only way this is caught.
 */
test("every route writes its audit line the way the audit expects", async () => {
  const { store } = shop({
    lines: [{
      id: "line-1", sale_id: SALE.id, status: "locked", source: "own",
      sku: "DV1748-601", size: "44", inventory_unit_record_id: "recUNIT0000000001", payout: 150
    }]
  });

  const written = [];
  const handlers = new Map();
  const keep = (verb) => (path, ...fns) => handlers.set(`${verb} ${path}`, fns[fns.length - 1]);

  mountBrokerDeals(
    { get: keep("GET"), post: keep("POST"), delete: keep("DELETE") },
    { store, audit: { record: async (line) => { written.push(line); } } }
  );

  let failed = null;

  await handlers.get("DELETE /api/admin/broker-deals/:id")(
    { body: {}, params: { id: SALE.id }, admin: { email: "test@lojiq.com" } },
    { json: () => {}, status: () => ({ json: (out) => { failed = out; } }) }
  );

  assert.equal(failed, null, failed && failed.error);
  assert.deepEqual(written.map((w) => w.action), ["broker_deal_deleted"]);
});

test("naming the margin works the offer back from what the buyer pays", async () => {
  const { store, tables } = shop({ lines: [line({ status: "draft", buyer_price: 200, payout: null })] });

  await store.priceLine({ lineId: tables.deal_lines[0].id, margin: 25 });

  // No consignor on it yet, so the ordinary case: 200 - 25.
  assert.equal(tables.deal_lines[0].payout, 175);
});

test("on margin goods the VAT over the gap is put back on the way to the offer", async () => {
  // No consignor on a draft, so what the line was added under is what tells
  // us: restricted to margin goods, it will be margin goods.
  const { store, tables } = shop({
    lines: [line({ status: "draft", buyer_price: 200, payout: null, vat_filter: "margin" })]
  });

  await store.priceLine({ lineId: tables.deal_lines[0].id, margin: 25 });

  // Keeping 25 means a gap of 25 x 1.21, so 200 - 30.25.
  assert.equal(tables.deal_lines[0].payout, 169.75);

  // And read back the other way, it is the 25 that was asked for.
  const row = lineRow(
    line({ buyer_price: 200, offer_id: offer().id }),
    offer({ vat_type: "Margin", offer_price: 169.75 })
  );

  assert.equal(row.margin, 25);
});

test("a margin needs a buyer price to be worked back from, and is not a second payout", async () => {
  const { store, tables } = shop({ lines: [line({ status: "draft", buyer_price: null, payout: null })] });

  await assert.rejects(
    () => store.priceLine({ lineId: tables.deal_lines[0].id, margin: 25 }),
    /Set what the buyer pays first/
  );

  await assert.rejects(
    () => store.priceLine({ lineId: tables.deal_lines[0].id, buyerPrice: 200, payout: 170, margin: 25 }),
    /not both/
  );
});
