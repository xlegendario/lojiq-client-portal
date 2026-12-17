/*
 * The Pricing tab and the order limits in Merchants, kept as one agreement.
 *
 * Saved in the Pricing tab, a store's margins become the Firm Range in
 * Merchants as well (Dario, 17-12-2026): Min Margin, and with it the Maximum
 * Buying Price on its orders. Target Margin, what we aim for first, moves
 * along and keeps the room above the Min Margin it has today.
 *
 * Before this the two were separate, and a store that priced under its Firm
 * Range sold pairs we were then not allowed to buy: consignors got a lower
 * offer instead of a confirmation (SNEAKEREGEER, 15-12-2026).
 *
 * The Pricing tab counts in what the pair costs, the Firm Range in what it
 * sells for. Both ends of that are worked out here by pricing every cost with
 * storeBandPrice, the function the shop's prices come from. Where several
 * margins end up in one Firm Range band the lowest counts, so a price built
 * from the store's own table always fits its own limit - a price of our own
 * stock too, on the margin the store set for that (`stock`).
 *
 * Firm Range stores only. A store on Percentage keeps its agreement.
 */
import { readMarginBands, stockBands, storeBandPrice } from "./vendor/storePricing.js";

/*
 * Written out, because Airtable leaves empty fields out of a record and the
 * dashes in these names differ from field to field.
 */
export const FIRM_RANGE_FIELDS = [
  "FR <75 Min Margin",
  "FR 75\u201399 Min Margin",
  "FR 100\u2013124 Min Margin",
  "FR 125\u2013149 Min Margin",
  "FR 150\u2013174 Min Margin",
  "FR 175\u2013199 Min Margin",
  "FR 200\u2013224 Min Margin",
  "FR 225\u2013249 Min Margin",
  "FR 250\u2013274 Min Margin",
  "FR 275\u2013299 Min Margin",
  "FR 300\u2013324 Min Margin",
  "FR 325\u2013349 Min Margin",
  "FR 350\u2013374 Min Margin",
  "FR 375\u2013399 Min Margin",
  "FR 400\u2013424 Min Margin",
  "FR 425\u2013449 Min Margin",
  "FR 450\u2013474 Min Margin",
  "FR 475\u2013499 Min Margin",
  "FR 500\u2013524 Min Margin",
  "FR 525\u2013549 Min Margin",
  "FR 550\u2013574 Min Margin",
  "FR 575\u2013599 Min Margin",
  "FR 600\u2013624 Min Margin",
  "FR 625\u2013649 Min Margin",
  "FR 650\u2013674 Min Margin",
  "FR 675\u2013699 Min Margin",
  "FR 700\u2013724 Min Margin",
  "FR 725\u2013749 Min Margin",
  "FR 750\u2013774 Min Margin",
  "FR 775\u2013799 Min Margin",
  "FR 800\u2013824 Min Margin",
  "FR 825\u2013849 Min Margin",
  "FR 850\u2013874 Min Margin",
  "FR 875\u2013899 Min Margin",
  "FR 900\u2013924 Min Margin",
  "FR 925\u2013949 Min Margin",
  "FR 950\u2013974 Min Margin",
  "FR 974> Min Margin",
  "FR <75 Target Margin",
  "FR 75\u201399 Target Margin",
  "FR 100\u2013124 Target Margin",
  "FR 125-149 Target Margin",
  "FR 150\u2013174 Target Margin",
  "FR 175\u2013199 Target Margin",
  "FR 200\u2013224 Target Margin",
  "FR 225\u2013249 Target Margin",
  "FR 250\u2013274 Target Margin",
  "FR 275\u2013299 Target Margin",
  "FR 300\u2013324 Target Margin",
  "FR 325\u2013349 Target Margin",
  "FR 350\u2013374 Target Margin",
  "FR 375\u2013399 Target Margin",
  "FR 400\u2013424 Target Margin",
  "FR 425\u2013449 Target Margin",
  "FR 450\u2013474 Target Margin",
  "FR 475-499 Target Margin",
  "FR 500-524 Target Margin",
  "FR 525-549 Target Margin",
  "FR 550-574 Target Margin",
  "FR 575-599 Target Margin",
  "FR 600-624 Target Margin",
  "FR 625-649 Target Margin",
  "FR 650-674 Target Margin",
  "FR 675-699 Target Margin",
  "FR 700-724 Target Margin",
  "FR 725-749 Target Margin",
  "FR 750-774 Target Margin",
  "FR 775-799 Target Margin",
  "FR 800-824 Target Margin",
  "FR 825-849 Target Margin",
  "FR 850-874 Target Margin",
  "FR 875-899 Target Margin",
  "FR 900-924 Target Margin",
  "FR 925-949 Target Margin",
  "FR 950-974 Target Margin",
  "FR 974> Target Margin"
];

const STEP = 0.5;

function first(value) {
  return Array.isArray(value) ? value[0] : value;
}

function bandStart(name) {
  if (name.includes("<")) return 0;
  if (name.includes(">")) return 975;

  return Number(name.match(/\d+/)[0]);
}

const STARTS = [...new Set(FIRM_RANGE_FIELDS.map(bandStart))].sort((a, b) => a - b);

export function followsPricing(merchantFields) {
  return String(first(merchantFields?.["Margin Method"]) ?? "").trim() === "Firm Range";
}

// The 76 Firm Range fields for these bands, each band { from, margin, stock? }.
export function firmRangeFields(bands, merchantFields) {
  const baseCosts = Number(first(merchantFields?.["Base Costs"])) || 0;
  const ours = stockBands(bands);
  const top = Math.max(bands[bands.length - 1].from, 1500) + 1;
  const lowest = new Map();

  for (let basis = STEP; basis <= top; basis += STEP) {
    const i = Math.max(bands.findLastIndex((b) => basis >= b.from), 0);

    for (const table of [bands, ours]) {
      const price = storeBandPrice({ basis, bands: table, merchantFields });
      const start = STARTS.findLast((from) => price >= from);

      lowest.set(start, Math.min(lowest.get(start) ?? Infinity, table[i].margin));
    }
  }

  // A band no price lands in takes the one below it; the first ones the one above.
  let last = lowest.get(STARTS.find((start) => lowest.has(start)));

  for (const start of STARTS) {
    last = lowest.get(start) ?? last;
    lowest.set(start, last);
  }

  // How far Target sits above Min in each band today; it stays that far above.
  const min = readMarginBands(merchantFields, "min");
  const target = readMarginBands(merchantFields, "target");
  const at = (list, start) => list.find((band) => start < band.upTo)?.margin ?? 0;
  const room = (start) => Math.max(at(target, start) - at(min, start), 0);

  return Object.fromEntries(FIRM_RANGE_FIELDS.map((name) => {
    const start = bandStart(name);
    // Merchants adds Base Costs on top of the margin itself.
    const margin = Math.max(lowest.get(start) - baseCosts, 0) + (name.endsWith("Target Margin") ? room(start) : 0);

    return [name, Math.round(margin * 100) / 100];
  }));
}
