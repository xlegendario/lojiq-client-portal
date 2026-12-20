// admin/consignorState.js
//
// The Deadline and Consignor columns on Processing: where the consignors of an
// order without a pair stand, and whether the clock is against us.
//
// The same rules as lib/orderAlerts.js in kickz-caviar-portal, which sends the
// Discord messages. Change them in both.

const HOUR = 3_600_000;
const REPLY_HOURS = 24;

const text = (value) => {
  const one = Array.isArray(value) ? value[0] : value;

  return String(one?.name ?? one ?? "").trim();
};
const when = (value) => {
  const at = Date.parse(text(value));

  return Number.isFinite(at) ? at : null;
};

export const OFFER_FIELDS = [
  "Consignment Inventory ID", "Consignment Confirm Message ID", "Withdrawn?", "Offer Date",
  "Seller ID (Lookup)", "Consignor Asked At", "Consignor Answer", "Consignor Answer At"
];

// What the two columns read from the order.
export const ORDER_FIELDS = ["Marketplace", "Marketplace Ship By", "Promised Ship By", "Sold From", "Linked Seller Offers", "Order Date"];

function answerOf(f) {
  const answer = text(f["Consignor Answer"]);
  const at = when(f["Consignor Answer At"]);
  const asked = when(f["Consignor Asked At"]);

  // An answer from before he was asked again does not count.
  if (answer && !(asked !== null && at !== null && at < asked)) return answer;

  return f["Withdrawn?"] === true ? "Denied" : "";
}

// offers: the fields of the order's Seller Offers.
export function consignorLabel(order, offers, now = Date.now()) {
  const isMarketplace = Boolean(text(order.Marketplace));
  const gone = [];
  let waiting = 0;
  let unasked = 0;

  for (const f of offers.filter((fields) => text(fields["Consignment Inventory ID"]))) {
    const seller = text(f["Seller ID (Lookup)"]);
    const answer = answerOf(f);
    // A store order asks him only after the store accepts; a marketplace at once.
    const asked = when(f["Consignor Asked At"]) ?? (isMarketplace ? when(f["Offer Date"]) : null);

    if (answer) gone.push({ seller, answer });
    else if (asked === null) text(f["Consignment Confirm Message ID"]) ? (waiting += 1) : (unasked += 1);
    else if (now - asked >= REPLY_HOURS * HOUR) gone.push({ seller, answer: "No reply" });
    else waiting += 1;
  }

  if (waiting) return "Waiting for reply";
  if (!gone.length) return unasked ? "Waiting for store" : "Nobody asked";

  // The one whose price was sold speaks for the order; the rest were spares.
  const soldFrom = text(order["Sold From"]).match(/^SE-\d+/)?.[0];
  const main = gone.find((entry) => entry.seller === soldFrom) || gone[0];

  return gone.length > 1 ? `${main.answer} (${gone.length})` : main.answer;
}

export const deadlineOf = (order) => when(order["Marketplace Ship By"]) ?? when(order["Promised Ship By"]);

// "late", "soon" (inside a day) or "". While our offer lies with the store the
// clock is not ours.
export function deadlineTone(order, label, now = Date.now()) {
  const at = deadlineOf(order);

  if (at === null || label === "Waiting for store") return "";

  return at <= now ? "late" : at - now < 24 * HOUR ? "soon" : "";
}

// Earliest deadline first, orders without one last, newest first among those.
export function byDeadline(a, b) {
  const x = deadlineOf(a.fields || {}) ?? Infinity;
  const y = deadlineOf(b.fields || {}) ?? Infinity;

  return x === y ? (when(b.fields?.["Order Date"]) || 0) - (when(a.fields?.["Order Date"]) || 0) : x < y ? -1 : 1;
}
