import test from "node:test";
import assert from "node:assert/strict";

import { createLabelInvoicesStore, invoicedTrackings, orderRefs, labelVatPlan, pickParcel, sendcloudDay, trackingsOf } from "../admin/adminLabelInvoices.js";

const APLUG = "recAPLUG000000001";
const UNION = "recUNION000000001";

const merchant = (id, fields) => ({ id, fields: { "Label Price DPD": 16, "Label Price UPS": 17.5, ...fields } });
const order = (id, client, tracking, status = "Fulfilled", shopify = "") => ({ id, fields: { "Order ID": `ORD-${id.slice(-3)}`, ...(shopify ? { "Shopify Order Number": shopify } : {}), Client: [client], "Tracking Number": tracking, "Fulfillment Status": status } });
const parcel = (tracking, carrier, created, status = "Delivered", extra = {}) => ({
  id: Math.floor(Math.random() * 1e6), tracking_number: tracking, carrier: { code: carrier }, date_created: created,
  status: { message: status }, shipment: { name: carrier === "dpd" ? "DPD Home" : "UPS® Standard" }, ...extra
});

function fakeAirtable(tables) {
  const writes = [];
  let next = 1;
  return {
    writes,
    tables,
    airtable: {
      async select(table) {
        return { records: (tables[table] || []).map((r) => ({ id: r.id, fields: r.fields })), offset: "" };
      },
      async byIds(table, ids) {
        return new Map((tables[table] || []).filter((r) => ids.includes(r.id)).map((r) => [r.id, { ...r.fields }]));
      },
      async update(table, id, fields) {
        writes.push({ op: "update", table, id, fields });
        const record = (tables[table] || []).find((r) => r.id === id);
        if (record) Object.assign(record.fields, fields);
        return { id };
      },
      async create(table, fields) {
        const id = `recNEW${String(next++).padStart(11, "0")}`;
        writes.push({ op: "create", table, id, fields });
        (tables[table] ||= []).push({ id, fields: { ...fields } });
        return { id };
      }
    }
  };
}

function fakeSendcloud(parcels) {
  const asked = [];
  return {
    asked,
    client: {
      configured: true,
      async parcels(tracking) {
        asked.push(tracking);
        return parcels.filter((p) => p.tracking_number === tracking);
      }
    }
  };
}

function fakeRompslomp() {
  const invoices = [];
  const created = [];
  return {
    invoices,
    created,
    client: {
      configured: true,
      async getContact(id) { return { id: Number(id), company_name: "APLUG.PL", vat_number: "PL5833471437" }; },
      async searchContacts() { return []; },
      async findInvoice(reference) { return invoices.find((i) => i.api_reference === reference) || null; },
      async createInvoice(body) {
        const inv = body.sales_invoice;
        const excl = inv.invoice_lines.reduce((s, l) => s + Number(l.price_per_unit), 0);
        const vat = inv.invoice_lines[0].vat_type_id === 701184043 ? 1.21 : 1;
        const made = { id: 5000 + invoices.length, status: "concept", invoice_number: null, date: inv.date, api_reference: inv.api_reference, price_with_vat: Math.round(excl * vat * 100) / 100, body };
        invoices.push(made);
        created.push(body);
        return made;
      },
      async publishInvoice(id) {
        const inv = invoices.find((i) => i.id === id);
        inv.status = "published";
        inv.invoice_number = `KC202611-${inv.id}`;
        return inv;
      },
      async pdf() { return Buffer.from("%PDF"); }
    }
  };
}

function setup({ extraOrders = [], extraParcels = [], labelInvoices = [] } = {}) {
  const base = fakeAirtable({
    Merchants: [
      merchant(APLUG, { "Store Name": "APLUG.PL", Country: "Poland", "Rompslomp Contact ID": "1541255311", "Label Invoicing Start": "2026-09-16" }),
      merchant(UNION, { "Store Name": "UNION Amsterdam", Country: "Netherlands", "Rompslomp Contact ID": "1390222862", "Label Price DPD": 0, "Label Price UPS": 10 })
    ],
    "Unfulfilled Orders Log": [
      order("recORD0000000001", APLUG, "05163003338141"),
      order("recORD0000000002", APLUG, "1Z3C79D9 6836 587837"),
      // two orders in one parcel
      order("recORD0000000003", APLUG, "05163003338189", "Fulfilled", "21653"),
      order("recORD0000000004", APLUG, "05163003338189", "Fulfilled", "21653"),
      order("recORD0000000012", APLUG, "05163003338189"),
      // a cancelled order whose parcel went out
      order("recORD0000000005", APLUG, "05163003338160", "Cancelled"),
      // before the start
      order("recORD0000000006", APLUG, "1ZG224X46804480532"),
      // not our label: Sendcloud does not know it
      order("recORD0000000007", APLUG, "1Z0VW7559191116019"),
      // label made in December: outside November
      order("recORD0000000008", APLUG, "1Z3C79D96834424999"),
      // another store's
      order("recORD0000000009", UNION, "1Z3C79D90000000001"),
      ...extraOrders
    ],
    "Label Invoices": labelInvoices
  });

  const sendcloud = fakeSendcloud([
    parcel("05163003338141", "dpd", "16-09-2026 10:01:00"),
    parcel("1Z3C79D96836587837", "ups", "19-10-2026 11:00:00"),
    parcel("05163003338189", "dpd", "07-11-2026 09:00:00"),
    parcel("05163003338160", "dpd", "01-10-2026 09:00:00"),
    parcel("1ZG224X46804480532", "ups", "02-01-2026 09:00:00"),
    parcel("1Z3C79D96834424999", "ups", "01-12-2026 09:00:00"),
    parcel("1Z3C79D90000000001", "ups", "05-11-2026 09:00:00"),
    ...extraParcels
  ]);
  const rompslomp = fakeRompslomp();
  const store = createLabelInvoicesStore({ airtable: base.airtable, rompslomp: rompslomp.client, sendcloud: sendcloud.client, today: () => "2026-12-01" });
  return { base, sendcloud, rompslomp, store };
}

test("helpers: trackings, days, VAT route", () => {
  assert.deepEqual(trackingsOf(" 1Z 0VW 755 91 9127 3420, 05163003338141\n05163003338141"), ["1Z0VW75591912734 20".replace(/\s/g, ""), "05163003338141"]);
  assert.equal(sendcloudDay("29-11-2026 10:58:10"), "2026-11-29");
  assert.equal(orderRefs([{ order_id: "ORD-1", store_order: "#21959" }, { order_id: "ORD-2", store_order: "" }]), "#21959 (ORD-1), ORD-2");
  assert.equal(labelVatPlan("Poland").label, "VAT0");
  assert.equal(labelVatPlan("Poland").withVatNumber, true);
  assert.equal(labelVatPlan("Netherlands").label, "VAT21");
  assert.deepEqual([...invoicedTrackings([{ fields: { Trackings: "05163003338141  DPD  €16.00  ORD-001  16-09-2026\n1Z3C  UPS" } }])], ["05163003338141", "1Z3C"]);
  assert.equal(pickParcel([parcel("X1234567", "ups", "", "Cancelled"), parcel("X1234567", "ups", "", "Delivered")], "X1234567").status.message, "Delivered");
});

test("list: only our labels of the store, from its start up to the month's end", async () => {
  const { store } = setup();
  const out = await store.list({ store: APLUG, month: "2026-11" });

  assert.deepEqual(out.stores.map((s) => s.name), ["APLUG.PL", "UNION Amsterdam"]);
  assert.deepEqual(out.labels.map((l) => l.tracking), ["05163003338141", "05163003338160", "1Z3C79D96836587837", "05163003338189"]);

  const byTracking = Object.fromEntries(out.labels.map((l) => [l.tracking, l]));
  assert.equal(byTracking["05163003338141"].price, 16);
  assert.equal(byTracking["1Z3C79D96836587837"].price, 17.5);
  assert.deepEqual(byTracking["05163003338189"].orders, ["ORD-003", "ORD-004", "ORD-012"]);
  assert.equal(byTracking["05163003338189"].order_refs, "#21653 (ORD-003, ORD-004), ORD-012");
  assert.equal(byTracking["05163003338189"].ticked, true);
  // Cancelled order, parcel out: shown, but not ticked to begin with.
  assert.equal(byTracking["05163003338160"].ticked, false);
  assert.match(byTracking["05163003338160"].note, /cancelled/);
});

test("list: a cancelled label is blocked, a carrier without a price too", async () => {
  const { store } = setup({
    extraOrders: [order("recORD0000000010", APLUG, "1Z3C79D86836566423"), order("recORD0000000011", APLUG, "JVGL05931316001710261064")],
    extraParcels: [parcel("1Z3C79D86836566423", "ups", "07-10-2026 09:00:00", "Cancelled"), parcel("JVGL05931316001710261064", "dhl", "24-10-2026 09:00:00", "Ready to send")]
  });
  const out = await store.list({ store: APLUG, month: "2026-11" });
  const byTracking = Object.fromEntries(out.labels.map((l) => [l.tracking, l]));
  assert.match(byTracking["1Z3C79D86836566423"].blocked, /cancelled/);
  assert.match(byTracking.JVGL05931316001710261064.blocked, /No label price for dhl/);
  assert.equal(byTracking.JVGL05931316001710261064.ticked, false);
});

test("book: one reverse-charged invoice, a Label Invoices row, and the labels are gone from the list", async () => {
  const { store, rompslomp, base } = setup();
  const trackings = ["05163003338141", "1Z3C79D96836587837", "05163003338189"];
  const out = await store.book({ store: APLUG, month: "2026-11", trackings });

  assert.equal(out.count, 3);
  assert.equal(out.total_excl, 49.5);
  assert.equal(out.amount, 49.5);
  assert.equal(out.vat, "VAT0");
  assert.equal(out.period, "16-09-2026 – 30-11-2026");

  const body = rompslomp.created[0].sales_invoice;
  assert.equal(body.date, "2026-11-30");
  assert.equal(body.due_date, "2026-12-07");
  assert.equal(body.vat_number, "PL5833471437");
  assert.equal(body.sale_type, "service");
  assert.equal(body.invoice_lines.length, 3);
  assert.ok(body.invoice_lines.every((l) => l.vat_type_id === 775036437 && l.account_id === 245273564));
  assert.equal(body.invoice_lines[2].extended_description, "05163003338189 · #21653 (ORD-003, ORD-004), ORD-012 · 07-11-2026");

  const row = base.writes.find((w) => w.op === "create" && w.table === "Label Invoices");
  assert.equal(row.fields["Payment Status"], "Open");
  assert.equal(row.fields.Amount, 49.5);
  assert.deepEqual(row.fields.Store, [APLUG]);
  assert.equal(row.fields.Labels, 3);

  const after = await store.list({ store: APLUG, month: "2026-11" });
  assert.deepEqual(after.labels.map((l) => l.tracking), ["05163003338160"]);
  assert.equal(after.invoices.length, 1);
});

test("book: running it again does not invoice twice", async () => {
  const { store, rompslomp, base } = setup();
  const trackings = ["05163003338141"];
  await store.book({ store: APLUG, month: "2026-11", trackings });
  // The row is lost (the run died after Rompslomp): the same labels again.
  base.tables["Label Invoices"] = [];
  await store.book({ store: APLUG, month: "2026-11", trackings });
  assert.equal(rompslomp.created.length, 1);
});

test("book: refuses a label that is not open, and a Dutch store gets 21%", async () => {
  const { store, rompslomp } = setup();
  await assert.rejects(store.book({ store: APLUG, month: "2026-11", trackings: ["1Z0VW7559191116019"] }), /not open/);
  await assert.rejects(store.book({ store: APLUG, month: "2026-11", trackings: ["1Z3C79D96834424999"] }), /not open/);

  const out = await store.book({ store: UNION, month: "2026-11", trackings: ["1Z3C79D90000000001"] });
  assert.equal(out.vat, "VAT21");
  assert.equal(out.amount, 12.1);
  assert.equal(rompslomp.created.at(-1).sales_invoice.vat_number, null);
  assert.equal(rompslomp.created.at(-1).sales_invoice.invoice_lines[0].vat_type_id, 701184043);
});
