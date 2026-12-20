import test from "node:test";
import assert from "node:assert/strict";

import { byDeadline, consignorLabel, deadlineTone } from "../admin/consignorState.js";
import { findView } from "../admin/adminViews.js";

const NOW = Date.parse("2026-12-20T20:00:00Z");
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const offer = (fields = {}) => ({ "Consignment Inventory ID": "inv", "Offer Date": ago(2), "Seller ID (Lookup)": ["SE-00633"], ...fields });
const order = { Marketplace: "Nordic Sneakers", "Sold From": "SE-00633 (asks EUR 50.00)" };

test("where the consignors stand", () => {
  const label = (offers, fields = order) => consignorLabel(fields, offers, NOW);

  assert.equal(label([]), "Nobody asked");
  assert.equal(label([offer()]), "Waiting for reply");
  assert.equal(label([offer({ "Withdrawn?": true })]), "Denied");
  assert.equal(label([offer({ "Offer Date": ago(30) })]), "No reply");
  assert.equal(label([offer({ "Withdrawn?": true }), offer()]), "Waiting for reply");
  assert.equal(label([offer({ "Withdrawn?": true, "Seller ID (Lookup)": ["SE-1"] }), offer({ "Offer Date": ago(30) })]), "No reply (2)");
  assert.equal(label([offer({ "Offer Date": ago(30) })], {}), "Waiting for store");
  // A regular seller's offer is not a consignor who was asked.
  assert.equal(label([offer({ "Consignment Inventory ID": "" })]), "Nobody asked");
});

test("late is red, the last day orange, the store's move neither", () => {
  const tone = (hours, label = "Denied") => deadlineTone({ "Marketplace Ship By": ago(-hours) }, label, NOW);

  assert.equal(tone(-1), "late");
  assert.equal(tone(5), "soon");
  assert.equal(tone(30), "");
  assert.equal(tone(-1, "Waiting for store"), "");
  assert.equal(deadlineTone({ "Promised Ship By": ago(1) }, "Denied", NOW), "late");
  assert.equal(deadlineTone({}, "Denied", NOW), "");
});

test("earliest deadline first, none last", () => {
  const rows = [{ id: "none", fields: {} }, { id: "late", fields: { "Marketplace Ship By": ago(5) } }, { id: "next", fields: { "Promised Ship By": ago(-5) } }];

  assert.deepEqual(rows.sort(byDeadline).map((row) => row.id), ["late", "next", "none"]);
});

test("Processing keeps an order sold on our stock after it falls to Outsource", () => {
  const { formula } = findView("store", "processing");

  assert.match(formula, /\{Marketplace\} != ''/);
  assert.match(formula, /\{Promised Ship By\} != ''/);
  assert.match(formula, /\{Linked Inventory Unit\} = ''/);
  assert.match(formula, /'Outsource'/);
});
