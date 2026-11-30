// admin/adminActions.js
//
// The buttons. Each action does what the existing flow does today, found by
// reading the services that own it - never a bare field write where the real
// flow does more:
//
//   Send Offer      store: Offer Sent? on, which the automation engine turns into
//                   the offer embed in the store's offer-requests channel
//                   (sendOfferRequestWebhook). Clearing offer_request_webhook_key
//                   makes it post again even when nothing changed.
//                   member WTB: the Kickz Caviar route the bots call,
//                   /api/member-wtb/send-current-offer-to-buyer.
//   Custom Price    Custom Offer, which Offer To Store / Offer To Buyer read first.
//                   An offer already sent is refreshed the same way as above.
//                   On a claimed deal (Processing) only the price changes: the
//                   store or buyer gets no new offer.
//   Edit Offer      a store offer already sent, at a new price of ours: the old
//                   offer embeds are deleted by the Discord updates bot first,
//                   so the store never sees the lower number it replaces.
//   Upload label    the WMS route the label-request page uses, which stores the
//                   PDF and moves a store order to Ready to Ship; a member WTB
//                   is forwarded by the WMS to Kickz Caviar.
//   Mark Shipped /  what the hourly tracking job does when AfterShip reports it
//   Mark Delivered  (lojiq-automation-engine trackingStatusSync): the statuses,
//                   the External Sales Log row and the same notifications.
//   Add Note        Shipping Notes. Nothing else reads it.
//   Solved          Issue Status = Solved, as the store's own button does.
//   Above Max       Allow Offers Above Max? on a store order. The WTB bot reads
//                   it when a seller offers: the Maximum Buying Price stops
//                   being the ceiling, undercutting other sellers still counts.
//
// Every action reads the record fresh, checks it may still run, and goes into
// the action log with what it changed.

import { MWTB_PROCESSING, PROCESSING, TABLES } from "./adminViews.js";
import { CANCELLABLE, HELD, IN_WAREHOUSE, ORDER_ACTIONS, OUTCOMES } from "./returns.js";
import { completeManualDeal, resendDealConfirmation, SELLER_FIELDS } from "./manualDeal.js";

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const first = (value) => (Array.isArray(value) ? value[0] : value);
const hasLinked = (value) => (Array.isArray(value) ? value.length > 0 : !!value);

// Kickz Caviar Discord server: claim, consignment and WTB channels live there.
const KC_DISCORD_SERVER = "922818998163361792";

const OPEN = ["Pending", "Outsource"];

/*
 * An order that is still being sourced, whoever is sourcing it.
 *
 * Every marketplace parks a fresh sale on its own "<name> Processing" while
 * the consignors are asked, and a claim sits on "Claim Processing". There
 * are ten of those statuses today and a new one appears with every
 * marketplace we add - Nordic Sneakers, Shade Studios and OBLIO were all
 * missing from the list in adminViews, which is why this reads the shape of
 * the name instead of naming them.
 *
 * It says nothing about whether a deal exists yet; that is the unit's job.
 */
const beingSourced = (f) => /\sProcessing$/.test(status(f));
const CLAIMED = { store: PROCESSING, mwtb: MWTB_PROCESSING };
const SHIPPABLE = ["Ready to Ship", "Fulfilled"];

class ActionError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

const said = (err) => {
  throw err instanceof ActionError ? err : new ActionError(err.message, Number(err.status) || 502);
};

/* ---------------- links ---------------- */

function channelUrl(id) {
  const channel = text(first(id));
  return /^\d{15,25}$/.test(channel) ? `https://discord.com/channels/${KC_DISCORD_SERVER}/${channel}` : "";
}

const webUrl = (value) => {
  const raw = text(first(value));
  return /^https?:\/\//i.test(raw) ? raw : "";
};

// Where "Discord" goes: the deal's own channel first, the same order the label
// and delay posts use to find it.
export function discordLink(source, f) {
  if (source === "store") {
    return channelUrl(f["Claimed Channel ID"]) || channelUrl(f["Consignment Created Channel ID"]) ||
      channelUrl(f["WTB Created Channel ID"]) || webUrl(f["Claim Message URL"]) || webUrl(f["Offer Message URL"]);
  }

  if (source === "mwtb") {
    return channelUrl(f["WTB Created Channel ID"]) || webUrl(f["Offer Message URL"]) || channelUrl(f["KC Offer Channel ID"]);
  }

  return "";
}

export const LINK_FIELDS = {
  store: ["Tracking URL", "Claimed Channel ID", "Consignment Created Channel ID", "WTB Created Channel ID", "Claim Message URL", "Offer Message URL"],
  mwtb: ["Tracking URL", "WTB Created Channel ID", "Offer Message URL", "KC Offer Channel ID"],
  queue: []
};

export function rowLinks(source, f) {
  return { track: webUrl(f["Tracking URL"]), discord: discordLink(source, f) };
}

/* ---------------- the actions ---------------- */

// The key sendOfferRequestWebhook in the automation engine stores after it
// posts an offer: VAT type | Offer To Store | Estimated Time. Same key, no post.
export function offerWebhookKey(f, offerToStore) {
  const estimated = text(first(f["Estimated Time"]?.name ?? f["Estimated Time"]));
  return [text(first(f["Offer VAT Type"]?.name ?? f["Offer VAT Type"])), String(offerToStore), estimated].join("|");
}

const status = (f) => text(f["Fulfillment Status"]);
const shipping = (f) => text(f["Shipping Status"]);

export const ACTIONS = {
  track: { label: "Track", kind: "link", sources: ["store", "mwtb"] },
  discord: { label: "Discord", kind: "link", sources: ["store", "mwtb"] },

  send_offer: {
    label: "Send Offer",
    sources: ["store", "mwtb"],
    needs: {
      store: ["Fulfillment Status", "Offer To Store", "Offer VAT Type", "Offer Sent?"],
      mwtb: ["Fulfillment Status", "Offer To Buyer", "Current Lowest Seller Offer", "Buyer Seller ID", "Offer Sent?"]
    },
    confirm: (source, f) =>
      source === "store"
        ? `Send the offer of € ${f["Offer To Store"]} (${text(f["Offer VAT Type"])}) to the store's offer-requests channel?${f["Offer Sent?"] ? " It was sent before; this posts it again and disables the old one." : ""}`
        : `Send the offer of € ${f["Offer To Buyer"]} to the buyer?${f["Offer Sent?"] ? " It was sent before; this posts it again and disables the old one." : ""}`,
    why(source, f) {
      if (!OPEN.includes(status(f))) return "Only open orders (Pending or Outsource) get an offer.";
      if (source === "store") {
        if (!(Number(f["Offer To Store"]) > 0)) return "There is no offer yet: no seller has offered and there is no Custom Price.";
        if (!text(f["Offer VAT Type"])) return "The offer has no VAT type yet.";
      } else {
        if (!(Number(f["Offer To Buyer"]) > 0)) return "There is no offer yet: no seller has offered and there is no Custom Price.";
        if (!first(f["Current Lowest Seller Offer"])) return "There is no seller offer to send.";
        if (!first(f["Buyer Seller ID"])) return "This want-to-buy has no buyer.";
      }
      return "";
    },
    async run({ source, record, deps }) {
      if (source === "store") {
        const fields = { "Offer Sent?": true, offer_request_webhook_key: "" };
        await deps.airtable.update(TABLES.store, record.id, fields);
        return { message: "Offer sent. The embed appears in the store's offer-requests channel within a minute.", changed: fields };
      }

      await deps.callKc("/api/member-wtb/send-current-offer-to-buyer", { member_wtb_record_id: record.id }, "portal");
      return { message: "Offer sent to the buyer.", changed: { "Offer Sent?": true } };
    }
  },

  custom_price: {
    label: "Custom Price",
    sources: ["store", "mwtb"],
    needs: { store: ["Fulfillment Status", "Custom Offer", "Offer Sent?", "Offer VAT Type", "Offer Accepted?", "Store Name", "Estimated Time"], mwtb: ["Fulfillment Status", "Custom Offer", "Offer Sent?"] },
    inputs: [
      { name: "price", label: "Offer price (€), empty to remove the custom price", type: "money", required: false, prefill: "Custom Offer" },
      // For orders where we set the price ourselves: the Order Processing Form then always uses it.
      { name: "accepted", label: "Also tick Offer Accepted? (we set this price ourselves)", type: "checkbox", required: false, sources: ["store"] }
    ],
    note: "An offer that was already sent is sent again at this price, unless you tick Offer Accepted?. Not sent yet? Press Send Offer afterwards.",
    why: (source, f) =>
      OPEN.includes(status(f)) || CLAIMED[source]?.includes(status(f))
        ? ""
        : "Only open orders (Pending or Outsource) and claimed deals (Processing) can get a custom price.",
    describe: async ({ source, record }) =>
      CLAIMED[source].includes(status(record.fields))
        ? { note: `This deal is already claimed: only the price changes, the ${source === "store" ? "store" : "buyer"} gets no new offer.${source === "store" ? " Offer Accepted? is only ticked when you tick it here." : ""}` }
        : {},
    async run({ source, record, input, deps }) {
      const raw = text(input.price).replace(",", ".");
      const price = raw === "" ? null : Math.round(Number(raw) * 100) / 100;

      if (price !== null && !(Number.isFinite(price) && price > 0 && price < 100000)) {
        throw new ActionError("Enter a price above € 0, or leave it empty to remove the custom price.", 400);
      }

      const before = record.fields["Custom Offer"] ?? null;
      const wasSent = Boolean(record.fields["Offer Sent?"]);

      // A claimed deal: the price is all that changes. Removing it is not
      // offered, since the price it would fall back to is not ours to know here.
      if (CLAIMED[source].includes(status(record.fields))) {
        if (price === null) throw new ActionError("This deal is already claimed: enter a price. Removing the custom price is only possible on an open order.", 400);

        const fields = { "Custom Offer": price };

        // A marketplace sale parked on "<name> Processing" where we agreed the
        // price ourselves: Manual Deal wants Offer Accepted? on, so the box is
        // honoured here too. Unticked, Offer Accepted? is left as it is.
        const accept = source === "store" && input.accepted === true;
        if (accept) fields["Offer Accepted?"] = true;

        // The engine posts a fresh offer embed whenever Offer To Store changes
        // while Offer Sent? is on (sendOfferRequestWebhook), whatever the
        // status. Offer To Store is Custom Offer as it is, so writing the key it
        // would build in the same update tells it this price was already sent.
        if (source === "store" && wasSent && text(first(record.fields["Offer VAT Type"]))) {
          fields.offer_request_webhook_key = offerWebhookKey(record.fields, price);
        }

        await deps.airtable.update(source === "store" ? TABLES.store : TABLES.mwtb, record.id, fields);

        return {
          message: `Custom price set to € ${price} on the claimed deal${accept ? " and Offer Accepted? ticked" : ""}. No new offer was sent.`,
          changed: { "Custom Offer": { from: before, to: price }, ...(accept ? { "Offer Accepted?": { from: Boolean(record.fields["Offer Accepted?"]), to: true } } : {}) }
        };
      }

      if (source === "store" && input.accepted === true) {
        if (price === null) throw new ActionError("Enter the price you agreed before ticking Offer Accepted?.", 400);

        // What Dario and his partner tick by hand in Airtable: the price and
        // Offer Accepted?, nothing else.
        const fields = { "Custom Offer": price, "Offer Accepted?": true };

        // Only when an offer already went to the store: the engine posts a new
        // one whenever the price changes while Offer Sent? is on, so it goes
        // off, and the old offer messages stop being clickable.
        if (wasSent) fields["Offer Sent?"] = false;

        await deps.airtable.update(TABLES.store, record.id, fields);

        const note = wasSent
          ? await deps.notify(deps.discordUpdatesUrl, {
              trigger_type: "disable-offer-messages",
              store_name: text(first(record.fields["Store Name"])),
              record_id: record.id,
              content: "✅ **Price agreed.** This offer is closed.",
              disable_edit: true
            }, "update to the store's offer messages")
          : "";

        return {
          message: `Custom price set to € ${price} and Offer Accepted? ticked.${note ? ` ${note}` : ""}`,
          changed: { "Custom Offer": { from: before, to: price }, "Offer Accepted?": { from: Boolean(record.fields["Offer Accepted?"]), to: true }, ...(wasSent ? { "Offer Sent?": false } : {}) }
        };
      }

      if (source === "store") {
        const fields = { "Custom Offer": price };
        if (wasSent) fields.offer_request_webhook_key = "";
        await deps.airtable.update(TABLES.store, record.id, fields);

        return {
          message: price === null ? "Custom price removed." : `Custom price set to € ${price}.${wasSent ? " The offer is sent again." : ""}`,
          changed: { "Custom Offer": { from: before, to: price } }
        };
      }

      await deps.airtable.update(TABLES.mwtb, record.id, { "Custom Offer": price });

      let resent = false;
      if (wasSent && price !== null) {
        await deps.callKc("/api/member-wtb/send-current-offer-to-buyer", { member_wtb_record_id: record.id }, "portal");
        resent = true;
      }

      return {
        message: price === null ? "Custom price removed." : `Custom price set to € ${price}.${resent ? " The offer is sent to the buyer again." : ""}`,
        changed: { "Custom Offer": { from: before, to: price } }
      };
    }
  },

  /*
   * A new price on an offer the store already has, usually a higher one: the
   * seller's payout stays as it is and the difference is ours.
   *
   * Custom Price does the same to the price but leaves the old embed in the
   * channel, disabled, with the lower number still on it. Here the bot
   * deletes it before the new offer is posted. The delete goes first: the
   * engine posts the new offer as soon as the price changes, and the bot
   * takes only the messages it already knew about off the list.
   */
  edit_offer: {
    label: "Edit Offer",
    sources: ["store"],
    needs: { store: ["Fulfillment Status", "Offer To Store", "Offer VAT Type", "Offer Sent?", "Offer Accepted?", "Custom Offer", "Store Name"] },
    inputs: [{ name: "price", label: "New offer price (€)", type: "money", required: true, prefill: "Offer To Store" }],
    note: "The store's current offer message is deleted and a new one is posted at this price. The seller's payout does not change.",
    confirm: (source, f) => `Replace the offer of € ${f["Offer To Store"]} that the store has now?`,
    why(source, f) {
      if (!OPEN.includes(status(f))) return "Only open orders (Pending or Outsource) can have their offer changed.";
      if (!f["Offer Sent?"]) return "No offer has been sent yet: use Custom Price, then Send Offer.";
      if (f["Offer Accepted?"]) return "The store already accepted this offer.";
      return "";
    },
    async run({ record, input, deps }) {
      const price = Number(text(input.price).replace(",", "."));

      if (!(Number.isFinite(price) && price > 0 && price < 100000)) {
        throw new ActionError("Enter a price above € 0.", 400);
      }

      const before = record.fields["Offer To Store"] ?? null;

      if (Number(before) === price) {
        throw new ActionError(`The store already has an offer of € ${price}.`);
      }

      const note = await deps.notify(deps.discordUpdatesUrl, {
        trigger_type: "delete-offer-messages",
        store_name: text(first(record.fields["Store Name"])),
        record_id: record.id
      }, "removal of the old offer message");

      const fields = { "Custom Offer": price, offer_request_webhook_key: "" };
      await deps.airtable.update(TABLES.store, record.id, fields);

      return {
        message: `Offer changed to € ${price}. The new offer appears in the store's offer-requests channel within a minute.${note ? ` ${note}` : ""}`,
        changed: { "Offer To Store": { from: before, to: price } }
      };
    }
  },

  upload_label: {
    label: "Upload",
    sources: ["store", "mwtb"],
    upload: true,
    needs: { store: ["Fulfillment Status", "Order ID"], mwtb: ["Fulfillment Status", "Member WTB ID"] },
    inputs: [
      { name: "tracking", label: "Tracking number", type: "text", required: true },
      { name: "file", label: "Shipping label (PDF)", type: "file", accept: "application/pdf", required: true }
    ],
    why(source, f) {
      const allowed = source === "store" ? ["Allocated", "Awaiting Label", "Requested Label", "Label Error"] : ["Allocated", "Requested Label"];
      return allowed.includes(status(f)) ? "" : `A label can be uploaded while the status is ${allowed.join(", ")}.`;
    },
    async run({ source, record, input, file, deps }) {
      const tracking = text(input.tracking).replace(/\s+/g, "");

      if (!/^[A-Za-z0-9-]{6,40}$/.test(tracking)) throw new ActionError("Enter the tracking number from the label.", 400);
      if (!file || file.length < 100 || file.subarray(0, 5).toString("latin1") !== "%PDF-") {
        throw new ActionError("The label must be a PDF file.", 400);
      }

      await deps.callWms("/api/label-request-submit", {
        record_id: record.id,
        type: source === "store" ? "store_order" : "member_wtb",
        tracking_number: tracking,
        file_name: `${tracking}.pdf`,
        file_type: "application/pdf",
        file_data_url: `data:application/pdf;base64,${file.toString("base64")}`
      });

      return {
        message: source === "store"
          ? "Label uploaded. The order is Ready to Ship and the label goes to the seller's channel."
          : "Label uploaded. The want-to-buy moves to Ready to Ship and the label goes to the seller.",
        changed: { "Tracking Number": tracking, label: "uploaded" }
      };
    }
  },

  /*
   * Ask the store for a label, for an order that never got the embed.
   *
   * Some orders reach Allocated or Requested Label without the label request
   * ever being posted, and until now only the consignor's Discord button
   * could post it. This calls the same Kickz Caviar route as the dashboard
   * button, which runs what that Discord button runs: a marketplace gets its
   * own label (SneakerAsk, Woovin, bol, Hypeneedz), every other order posts
   * the Label Request embed in the store's channel - or ours, when the store
   * has none - and only then moves to Requested Label.
   *
   * Pressing it on Requested Label posts the request again, which is the
   * point for a store order whose embed went missing. A marketplace order
   * there already has a label made, and a second press would make another.
   */
  request_label: {
    label: "Request Label",
    sources: ["store"],
    needs: { store: ["Fulfillment Status", "Marketplace", "Store Name"] },
    confirm: (source, f) => {
      const marketplace = text(f.Marketplace);
      if (marketplace) return `Make the ${marketplace} label for this order now, as when the consignor presses Request Label?`;

      return status(f) === "Requested Label"
        ? "Post the label request to the store again? Use this when the store never got it; a store that did will see it twice."
        : "Send the label request to the store? The order moves to Requested Label once it is posted.";
    },
    why(source, f) {
      const allowed = ["Allocated", "Awaiting Label", "Requested Label", "Label Error"];
      if (!allowed.includes(status(f))) return `A label can be requested while the status is ${allowed.join(", ")}.`;
      if (text(f.Marketplace) && status(f) === "Requested Label") {
        return `The ${text(f.Marketplace)} label was already requested; asking again would make a second one.`;
      }
      return "";
    },
    async run({ record, deps }) {
      const before = status(record.fields);
      const marketplace = text(record.fields.Marketplace);

      await deps.callKc("/api/dashboard/request-label", { order_record_id: record.id });

      return {
        message: marketplace
          ? `The ${marketplace} label is requested; it goes to the seller once it is made.`
          : `Label request posted for ${text(first(record.fields["Store Name"])) || "the store"}. The order is on Requested Label.`,
        changed: { "Fulfillment Status": { from: before, to: "Requested Label" }, label_request: "posted" }
      };
    }
  },

  mark_shipped: {
    label: "Mark Shipped",
    sources: ["store", "mwtb"],
    needs: {
      store: ["Fulfillment Status", "Shipping Status", "Order ID", "Store Name", "Shopify Order Number", "Product Name", "Size", "SKU", "Tracking Number", "Tracking URL", "Picture", "Record ID"],
      mwtb: ["Fulfillment Status", "Shipping Status"]
    },
    confirm: () => "Mark this as shipped? Status becomes Fulfilled / Shipped and the store gets the shipped update, as when tracking picks it up.",
    why(source, f) {
      if (["Shipped", "Delivered"].includes(shipping(f))) return `It is already ${shipping(f)}.`;
      return SHIPPABLE.includes(status(f)) ? "" : "Only orders that are Ready to Ship can be marked shipped.";
    },
    async run({ source, record, deps }) {
      const fields = { "Fulfillment Status": "Fulfilled", "Shipping Status": "Shipped" };
      const table = source === "store" ? TABLES.store : TABLES.mwtb;

      await deps.airtable.update(table, record.id, fields);

      // A want-to-buy gets no shipped notification, like in the tracking job.
      if (source === "mwtb") return { message: "Marked shipped.", changed: fields };

      const notes = [];
      notes.push(await deps.notify(deps.itemShippedUrl, itemShippedBody(record), "shipped update to the store"));

      return { message: ["Marked shipped.", ...notes.filter(Boolean)].join(" "), changed: fields };
    }
  },

  mark_delivered: {
    label: "Mark Delivered",
    sources: ["store", "mwtb"],
    needs: {
      store: ["Fulfillment Status", "Shipping Status", "Order ID", "Store Name", "Shopify Order Number", "Product Name", "SKU", "Size", "Brand", "Linked Seller ID", "Linked Inventory Unit", "Linked Item ID"],
      mwtb: ["Fulfillment Status", "Shipping Status", "Member WTB ID", "Product Name", "SKU", "Size", "Brand", "Buyer Seller ID", "Payment Status"]
    },
    confirm: () => "Mark this as delivered? Status becomes Fulfilled / Delivered and the delivered message is posted, as when tracking picks it up.",
    why(source, f) {
      if (shipping(f) === "Delivered") return "It is already delivered.";
      return SHIPPABLE.includes(status(f)) ? "" : "Only orders that are Ready to Ship or Fulfilled can be marked delivered.";
    },
    async run({ source, record, deps }) {
      const fields = { "Fulfillment Status": "Fulfilled", "Shipping Status": "Delivered" };
      const table = source === "store" ? TABLES.store : TABLES.mwtb;
      const f = record.fields;

      await deps.airtable.update(table, record.id, fields);

      const notes = [];

      if (source === "store") {
        const [seller, unit] = await Promise.all([
          deps.firstLinked("Sellers Database", f["Linked Seller ID"], ["Full Name", "Discord", "Seller ID"]),
          deps.firstLinked(TABLES.units, f["Linked Inventory Unit"], ["Item ID", "Payment Status"])
        ]);

        notes.push(await deps.notify(deps.deliveredWebhookUrl, deliveredBody(f, seller, unit), "delivered message"));
      } else {
        const buyer = await deps.firstLinked("Sellers Database", f["Buyer Seller ID"], ["Full Name", "Seller ID"]);
        notes.push(await deps.notify(deps.deliveredWebhookUrl, memberWtbDeliveredBody(f, buyer), "delivered message"));
      }

      // The seller's payout is counted from the delivery day.
      if (deps.recordDelivery) {
        notes.push(await deps.recordDelivery({
          reference: text(source === "store" ? f["Order ID"] : f["Member WTB ID"]),
          kind: source === "store" ? "order" : "member_wtb",
          recordId: record.id
        }));
      }

      return { message: ["Marked delivered.", ...notes.filter(Boolean)].join(" "), changed: fields };
    }
  },

  accept: {
    label: "Accept",
    sources: ["store", "mwtb"],
    negotiation: true,
    needs: { store: ["Fulfillment Status", "Store Name", "Order ID"], mwtb: ["Fulfillment Status", "Buyer Seller ID", "Member WTB ID"] },
    inputs: [{ name: "choice", label: "Offer", type: "choice", required: true }],
    why(source, f) {
      // Kickz Caviar's store-accept only takes an order in Outsource.
      if (source === "store") return status(f) === "Outsource" ? "" : "An offer can be accepted once the order is in Outsource.";
      if (!first(f["Buyer Seller ID"])) return "This want-to-buy has no buyer.";
      return OPEN.includes(status(f)) ? "" : "Only open want-to-buys (Pending or Outsource) have offers.";
    },
    options: (ctx) => negotiationOptions(ctx, "accept"),
    async run(ctx) {
      const option = await chosenOption(ctx, "accept");
      const { source, record, deps } = ctx;
      let data;

      if (source === "store") {
        const storeName = text(first(record.fields["Store Name"]));
        let roundId = option.roundId;

        // A fresh offer first becomes a round, then that round is accepted:
        // the same two calls as the store's Accept.
        if (!roundId) {
          const created = await deps.callKc("/api/counter-offers/create-fresh-round", {
            order_record_id: record.id,
            seller_offer_record_id: option.sellerOfferId,
            store_name: storeName
          });
          roundId = text(created.counter_offer_record_id);
          if (!roundId) throw new ActionError("Kickz Caviar did not open a round for this offer. Nothing was accepted.", 502);
        }

        data = await deps.callKc(`/api/counter-offers/${encodeURIComponent(roundId)}/store-accept`, { store_name: storeName });
      } else {
        data = await deps.callKc("/api/dashboard/buying/accept-offer", {
          member_wtb_record_id: record.id,
          seller_record_id: first(record.fields["Buyer Seller ID"]),
          ...(option.roundId ? { counter_offer_record_id: option.roundId } : {}),
          ...(option.sellerOfferId ? { seller_offer_record_id: option.sellerOfferId } : {}),
          // The negotiated amount travels with the accept, as the buyer's button sends it.
          ...(option.roundId && Number.isFinite(option.payout) ? { override_price: option.payout, override_vat_type: option.vatType } : {})
        });
      }

      const message = data?.awaiting_consignor_confirmation
        ? data.already_asked
          ? "The consignor was already asked to confirm this sale. Nothing else happens until they do."
          : "Accepted. This is a consignment pair: the consignor is asked to confirm first."
        : "Offer accepted. The deal goes ahead as when the " + (source === "store" ? "store" : "buyer") + " accepts.";

      return { message, changed: { accepted: option.summary } };
    }
  },

  counter: {
    label: "Counter",
    sources: ["store", "mwtb"],
    negotiation: true,
    needs: { store: ["Fulfillment Status", "Store Name", "Order ID"], mwtb: ["Fulfillment Status", "Buyer Seller ID", "Member WTB ID"] },
    inputs: [
      { name: "choice", label: "Offer", type: "choice", required: true },
      { name: "price", label: "Counter price (€, whole euros)", type: "money", required: true }
    ],
    why(source, f) {
      if (source === "mwtb" && !first(f["Buyer Seller ID"])) return "This want-to-buy has no buyer.";
      return OPEN.includes(status(f)) ? "" : "Only open orders (Pending or Outsource) can be countered.";
    },
    options: (ctx) => negotiationOptions(ctx, "counter"),
    async run(ctx) {
      const price = Number(text(ctx.input.price).replace(",", "."));

      if (!Number.isInteger(price) || price <= 0) throw new ActionError("Enter the counter in whole euros, above € 0.", 400);

      const option = await chosenOption(ctx, "counter");
      const { source, record, deps } = ctx;

      if (source === "store") {
        const storeName = text(first(record.fields["Store Name"]));

        if (option.roundId) {
          await deps.callKc(`/api/counter-offers/${encodeURIComponent(option.roundId)}/store-counter`, { store_name: storeName, price });
        } else {
          // Round one goes to every seller who offered, as the store's own Counter does.
          await deps.callKc("/api/counter-offers/create", { order_record_id: record.id, store_counter_price: price });
        }
      } else {
        const buyer = first(record.fields["Buyer Seller ID"]);

        if (option.roundId) {
          await deps.callKc(`/api/dashboard/buying-counter-offers/${encodeURIComponent(option.roundId)}/buyer-counter`, { price, seller_record_id: buyer });
        } else {
          await deps.callKc("/api/dashboard/buying-counter-offers/create-from-fresh", {
            member_wtb_record_id: record.id,
            seller_offer_record_id: option.sellerOfferId,
            price,
            seller_record_id: buyer
          });
        }
      }

      return { message: `Counter of € ${price} sent to the seller.`, changed: { counter: price, on: option.summary } };
    }
  },

  /*
   * Let sellers offer above the store's Maximum Buying Price on one order.
   *
   * Asked for because deals were lost by a few euro: a seller five above the
   * maximum was refused by the bot and never became an offer at all. With this
   * on, the offer goes through and the store sees it like any other - above
   * what it said it would pay, so it can still say no. Pressing it again puts
   * the maximum back.
   */
  above_max: {
    label: "Above Max",
    sources: ["store"],
    needs: { store: ["Allow Offers Above Max?", "Maximum Buying Price"] },
    confirm: (source, f) => {
      const max = Number(f["Maximum Buying Price"]) > 0 ? `€ ${f["Maximum Buying Price"]}` : "the maximum";

      return f["Allow Offers Above Max?"]
        ? `Make the Maximum Buying Price (${max}) the limit for seller offers again?`
        : `Let sellers offer above the Maximum Buying Price (${max}) on this order? They still have to undercut the other offers, and the store decides whether it pays the higher price.`;
    },
    why: (source, f) => (OPEN.includes(status(f)) ? "" : "Only open orders (Pending or Outsource) take seller offers."),
    async run({ record, deps }) {
      const before = Boolean(record.fields["Allow Offers Above Max?"]);
      const after = !before;

      await deps.airtable.update(TABLES.store, record.id, { "Allow Offers Above Max?": after });

      return {
        message: after
          ? "Sellers can now offer above the Maximum Buying Price on this order."
          : "The Maximum Buying Price is the limit again.",
        changed: { "Allow Offers Above Max?": { from: before, to: after } }
      };
    }
  },

  manual_deal: {
    label: "Manual Deal",
    sources: ["store"],
    needs: { store: ["Fulfillment Status", "Order ID", "Custom Offer", "Offer Accepted?", "Linked Inventory Unit"] },
    inputs: [
      { name: "seller", label: "Seller ID (e.g. SE-00035)", type: "text", required: true, max: 20 },
      { name: "payout", label: "Payout (€)", type: "money", required: true },
      { name: "vat", label: "VAT Type", type: "select", required: true, options: ["Margin", "VAT0", "VAT21"] }
    ],
    note: "Makes the deal right away: the approved Order Processing Form, the Inventory Unit, the purchase in Rompslomp, the label request, and the Deal Confirmation mail to the seller.",
    // Not a block: sometimes the deal is made before the store has said yes.
    // The page asks "are you sure" first, and the server wants that answer.
    warn: (source, f) =>
      f["Offer Accepted?"]
        ? ""
        : "Offer Accepted? is not ticked on this order: the store has not accepted a price yet. Make the deal anyway?",
    /*
     * A marketplace sale spends its first day on "<marketplace> Processing"
     * while the consignors are asked, and a pair we dropship has no
     * consignor to wait for - so that is exactly when this button is wanted.
     * It used to be refused there, and the order had to be pushed to
     * Outsource by hand first.
     *
     * The unit is what this really turns on. completeManualDeal creates one
     * unconditionally, so on an order that already has one it would make a
     * second unit and book the purchase in Rompslomp twice. That could not
     * happen while only Pending and Outsource were allowed; it can on a
     * claimed deal, so it is refused outright.
     */
    why: (source, f) =>
      hasLinked(f["Linked Inventory Unit"])
        ? "This order already has an Inventory Unit, so the deal is made."
        : OPEN.includes(status(f)) || beingSourced(f)
          ? ""
          : "A manual deal is made on an order that is still open or being sourced.",
    async run({ record, input, deps }) {
      const sellerCode = text(input.seller).toUpperCase().replace(/\s+/g, "");
      if (!/^SE-\d{3,6}$/.test(sellerCode)) throw new ActionError("Enter the Seller ID as SE- followed by its number, e.g. SE-00035.", 400);

      const payout = Number(text(input.payout).replace(",", "."));
      if (!(Number.isFinite(payout) && payout > 0 && payout < 100000)) throw new ActionError("Enter the payout above € 0.", 400);

      const vat = text(input.vat);
      if (!["Margin", "VAT0", "VAT21"].includes(vat)) throw new ActionError("Choose the VAT type: Margin, VAT0 or VAT21.", 400);

      // Seller ID is a formula, so the form links the seller's record.
      const { records } = await deps.airtable.select("Sellers Database", {
        formula: `TRIM({Seller ID} & '') = '${sellerCode}'`,
        fields: SELLER_FIELDS,
        pageSize: 2,
        maxRecords: 2
      });

      if (!records.length) throw new ActionError(`No seller found with Seller ID ${sellerCode}.`, 404);

      const seller = records[0];
      const sellerName = text(seller.fields?.["Company Name"]) || text(seller.fields?.["Full Name"]) || sellerCode;

      // The form stays the record of the deal. Make 10.1.2 used to pick it
      // up from "Approved?"; the rest is now done here (admin/manualDeal.js).
      const created = await deps.airtable.create("Order Processing Form", {
        "Linked Order ID": [record.id],
        "Linked Seller ID": [seller.id],
        "Payout (€)": payout,
        "VAT Type": vat,
        Agreement: true,
        "Approved?": true
      });

      const deal = await completeManualDeal({ orderRecordId: record.id, seller, payout, vat, deps });
      const booked = deal.booking ? ` Booked in Rompslomp${deal.booking.expense_number ? ` (${deal.booking.expense_number})` : ""}.` : "";

      return {
        message:
          `Deal made for ${text(record.fields["Order ID"])}: ${sellerName} (${sellerCode}), € ${payout} ${vat}. ` +
          `Inventory Unit made.${booked}${deal.notes.length ? ` ${deal.notes.join(" ")}` : ""}`,
        changed: {
          order_processing_form: created.id,
          inventory_unit: deal.unitId,
          rompslomp_expense: deal.booking?.expense_id || null,
          seller: sellerCode,
          payout,
          vat
        }
      };
    }
  },

  /*
   * The Deal Confirmation mail again, for a deal already made: the seller
   * and payout come from the order's Inventory Unit (admin/manualDeal.js).
   */
  deal_mail: {
    label: "Resend deal mail",
    sources: ["store"],
    needs: { store: ["Fulfillment Status", "Order ID", "Linked Inventory Unit"] },
    confirm: () => "Mail the Deal Confirmation to the seller of this pair again? A seller who already has it gets it twice.",
    why: (source, f) => (first(f["Linked Inventory Unit"]) ? "" : "This order has no Inventory Unit, so there is no deal to confirm."),
    async run({ record, deps }) {
      const out = await resendDealConfirmation({ orderRecordId: record.id, unitRecordId: first(record.fields["Linked Inventory Unit"]), deps });
      if (!out.sent) throw new ActionError(out.note);
      return { message: `${text(record.fields["Order ID"])}: ${out.note}`, changed: { deal_mail: "sent" } };
    }
  },

  /*
   * Cancel, from Allocated up to Completed: the order comes off, the invoice
   * is credited and the pair goes where it really is. Everything it does is
   * in admin/returns.js; a pair coming back is closed by the WMS scan.
   */
  cancel_order: {
    label: "Cancel order",
    sources: ["store", "mwtb"],
    needs: {
      store: ["Fulfillment Status", "Shipping Status", "Order ID", "Store Name", "Linked Inventory Unit", "Invoice Status", "Rompslomp Credit Invoice Number"],
      mwtb: ["Fulfillment Status", "Shipping Status", "Member WTB ID", "Linked Inventory Unit"]
    },
    inputs: [
      { name: "order_action", label: "What happens to the order?", type: "select", required: true, options: Object.entries(ORDER_ACTIONS).map(([value, label]) => ({ value, label })) },
      { name: "shipped", label: "Was the pair shipped?", type: "select", required: true, options: [{ value: "shipped", label: "Yes" }, { value: "not_shipped", label: "No, not shipped yet" }] },
      { name: "outcome", label: "What happens to this pair?", type: "select", required: true, showIf: { shipped: ["shipped"] }, options: Object.entries(OUTCOMES).map(([value, label]) => ({ value, label })) },
      { name: "held", label: "What happens to this pair?", type: "select", required: true, showIf: { shipped: ["not_shipped"] }, options: Object.entries(HELD).map(([value, label]) => ({ value, label })) },
      { name: "warehouse", label: "And then?", type: "select", required: true, showIf: { shipped: ["not_shipped"], held: ["warehouse"] }, options: Object.entries(IN_WAREHOUSE).map(([value, label]) => ({ value, label })) },
      { name: "location", label: "Where does it stay?", type: "select", required: true, showIf: { shipped: ["shipped"], outcome: ["store_consign"] }, options: [] },
      { name: "new_location", label: "New location (shop or reseller)", type: "text", required: true, max: 60, showIf: { shipped: ["shipped"], outcome: ["store_consign"], location: ["__new"] } },
      { name: "reason", label: "Reason or flaw (goes on the unit)", type: "text", required: false, max: 300 }
    ],
    why(source, f) {
      if (text(f["Rompslomp Credit Invoice Number"])) return `Already cancelled and credited (${text(f["Rompslomp Credit Invoice Number"])}).`;
      if (CANCELLABLE.includes(status(f))) return "";
      // A marketplace order Woovin closed while its pair was still on it.
      if (status(f) === "Cancelled" && first(f["Linked Inventory Unit"])) return "";
      return "Cancel is for orders that have a pair: from Allocated up to Completed.";
    },
    describe: ({ source, record, deps }) => deps.returns.describeCancel(source, record).catch(said),
    async run({ source, record, input, deps, actor }) {
      // What went wrong is said as it is: a cancel that stops halfway has to
      // be finished by hand, and "something went wrong" does not say where.
      const out = await deps.returns.cancelOrder({ table: source, recordId: record.id, input, by: text(actor?.name) || text(actor?.email) }).catch(said);
      return { message: out.message, changed: { return: out.return_number ? `RET-${out.return_number}` : "", log: out.log, todo: out.todos.map((t) => t.text) } };
    }
  },

  add_note: {
    label: "Add Note",
    sources: ["store"],
    needs: { store: ["Shipping Notes"] },
    inputs: [{ name: "note", label: "Shipping note", type: "text", required: false, prefill: "Shipping Notes", max: 250 }],
    why: () => "",
    async run({ record, input, deps }) {
      const note = text(input.note).slice(0, 250);
      const before = text(record.fields["Shipping Notes"]);

      await deps.airtable.update(TABLES.store, record.id, { "Shipping Notes": note });

      return { message: note ? "Note saved." : "Note removed.", changed: { "Shipping Notes": { from: before, to: note } } };
    }
  },

  solved: {
    label: "Solved",
    sources: ["store"],
    needs: { store: ["Issue Status"] },
    confirm: () => "Mark this issue as solved? The issue note stays on the order.",
    why: (source, f) => (text(f["Issue Status"]) === "Troubled" ? "" : "This order has no open issue."),
    async run({ record, deps }) {
      const fields = { "Issue Status": "Solved" };
      await deps.airtable.update(TABLES.store, record.id, fields);
      return { message: "Issue marked solved.", changed: fields };
    }
  }
};

/* ---------------- negotiation ---------------- */

// The offers a store or buyer sees on their own Offers tab for this record,
// read from the same Kickz Caviar lists the client portal reads:
//   fresh     an offer nobody has answered yet        -> Accept, Counter (round one)
//   round     the seller countered, it is our turn    -> Accept, Counter (next round)
//   waiting   our counter, waiting for the seller     -> shown, no button
async function loadNegotiation({ source, record, deps }) {
  if (source === "store") {
    const storeName = text(first(record.fields["Store Name"]));
    if (!storeName) throw new ActionError("This order has no store.");

    const [fresh, open, countered] = await Promise.all([
      deps.getKc("/api/dashboard/store-offers", { store_name: storeName }),
      deps.getKc("/api/dashboard/store-counter-offers", { store_name: storeName, filter: "open" }),
      deps.getKc("/api/dashboard/store-counter-offers", { store_name: storeName, filter: "countered" })
    ]);

    const mine = (list) => (list?.items || []).filter((item) => item.order_record_id === record.id);

    return {
      fresh: mine(fresh).map((item) => ({
        id: `fresh:${item.seller_offer_record_id}`,
        kind: "fresh",
        sellerOfferId: text(item.seller_offer_record_id),
        amount: item.offer,
        vatType: text(item.vat_type),
        myOffer: item.my_offer,
        noRoom: Boolean(item.no_room_to_counter)
      })),
      rounds: mine(open).map((item) => ({
        id: `round:${item.id}`,
        kind: "round",
        roundId: text(item.id),
        sellerOfferId: text(item.seller_offer_record_id),
        amount: item.sellers_offer,
        payout: Number(item.sellers_offer_payout),
        vatType: text(item.vat_type),
        myOffer: item.my_offer
      })),
      waiting: mine(countered).map((item) => ({ amount: item.my_offer, sellerAmount: item.sellers_offer }))
    };
  }

  const buyer = first(record.fields["Buyer Seller ID"]);
  if (!buyer) throw new ActionError("This want-to-buy has no buyer.");

  const [fresh, open, countered] = await Promise.all([
    deps.getKc("/api/dashboard/buying-offers", { seller_record_id: buyer }),
    deps.getKc("/api/dashboard/buying-counter-offers", { seller_record_id: buyer, filter: "open" }),
    deps.getKc("/api/dashboard/buying-counter-offers", { seller_record_id: buyer, filter: "countered" })
  ]);

  const mine = (list, key) => (list?.items || []).filter((item) => (item[key] || item.member_wtb_record_id) === record.id);

  return {
    fresh: mine(fresh, "id").map((item) => ({
      id: `fresh:${item.seller_offer_record_id}`,
      kind: "fresh",
      sellerOfferId: text(item.seller_offer_record_id),
      amount: item.offer,
      vatType: text(item.vat_type),
      myOffer: item.my_offer,
      noRoom: Boolean(item.no_room_to_counter)
    })),
    rounds: mine(open, "member_wtb_record_id").map((item) => ({
      id: `round:${item.id}`,
      kind: "round",
      roundId: text(item.id),
      sellerOfferId: text(item.seller_offer_record_id),
      amount: item.sellers_offer,
      payout: Number(item.sellers_offer_payout),
      vatType: text(item.vat_type),
      myOffer: item.my_offer
    })),
    waiting: mine(countered, "member_wtb_record_id").map((item) => ({ amount: item.my_offer, sellerAmount: item.sellers_offer }))
  };
}

// Kickz Caviar sends these amounts already formatted, usually with the sign.
const euro = (value) => {
  const raw = text(value);
  if (!raw || raw === "-") return "";
  return raw.startsWith("€") ? raw : `€ ${raw}`;
};

function describeOption(option, who) {
  const vat = option.vatType ? ` (${option.vatType})` : "";
  const mine = euro(option.myOffer) ? ` · last ${who} offer ${euro(option.myOffer)}` : "";

  return option.kind === "fresh"
    ? `Offer ${euro(option.amount)}${vat}${mine}`
    : `Seller countered ${euro(option.amount)}${vat}${mine}`;
}

async function negotiationOptions(ctx, mode) {
  const who = ctx.source === "store" ? "store" : "buyer";
  const { fresh, rounds, waiting } = await loadNegotiation(ctx);

  const options = [...rounds, ...fresh]
    .filter((option) => mode !== "counter" || !option.noRoom)
    .map((option) => ({ ...option, summary: describeOption(option, who) }));

  if (options.length) return { options };

  const waitingText = waiting.length
    ? `The ${who}'s counter of ${euro(waiting[0].amount) || "an amount"} is waiting for the seller.`
    : "";

  if (mode === "counter" && fresh.some((option) => option.noRoom)) {
    return { options: [], blocked: `There is no room left to counter: the offer is within € 2.50 of the ${who}'s highest counter. Accept or wait for a better offer.` };
  }

  return { options: [], blocked: waitingText || `There is no open offer to ${mode === "accept" ? "accept" : "counter"} right now.` };
}

// The option picked in the dialog, looked up again: an offer that moved on
// in the meantime is refused rather than acted on.
async function chosenOption(ctx, mode) {
  const { options } = await negotiationOptions(ctx, mode);
  const option = options.find((candidate) => candidate.id === text(ctx.input.choice)) || (options.length === 1 && !text(ctx.input.choice) ? options[0] : null);

  if (!option) throw new ActionError("This offer changed in the meantime. Open the button again to see the current one.");

  return option;
}

/* ---------------- notification bodies (as the tracking job sends them) ---------------- */

function itemShippedBody(record) {
  const f = record.fields;

  return {
    trigger_type: "item-shipped",
    store_name: first(f["Store Name"]) || "",
    shopify_order_number: f["Shopify Order Number"] || "",
    product_name: f["Product Name"] || "",
    size: f.Size || "",
    sku: first(f.SKU) || "",
    tracking_number: f["Tracking Number"] || "",
    tracking_url: f["Tracking URL"] || "",
    picture_url: first(f.Picture)?.url || "",
    record_id: f["Record ID"] || record.id
  };
}

function deliveredBody(f, seller, unit) {
  const itemId = first(f["Linked Item ID"]) || first(unit?.["Item ID"]) || "";
  const consignment = String(itemId).includes("CS-");
  const sellerField = consignment
    ? { name: "Seller Name:", value: seller?.["Full Name"] || "Unknown" }
    : { name: "Seller Discord:", value: seller?.Discord || "Unknown" };

  return {
    embeds: [{
      title: "📦 ITEM DELIVERED!",
      description: `**${f["Product Name"] || ""}**\n${first(f.SKU) || ""}\n${f.Size || ""}\n${f.Brand || ""}`,
      color: 16776960,
      fields: [
        { name: "Store:", value: first(f["Store Name"]) || "Unknown", inline: false },
        { name: "Order ID:", value: f["Order ID"] || "", inline: true },
        { name: "Shopify Order:", value: f["Shopify Order Number"] || "", inline: true },
        { name: "​", value: "​", inline: false },
        { ...sellerField, inline: true },
        { name: "Seller ID:", value: seller?.["Seller ID"] || "Unknown", inline: true },
        { name: "Payment Status:", value: unit?.["Payment Status"] || "Unknown", inline: false }
      ]
    }]
  };
}

function memberWtbDeliveredBody(f, buyer) {
  return {
    embeds: [{
      title: "📦 MEMBER WTB DELIVERED!",
      description: `**${f["Product Name"] || ""}**\n${first(f.SKU) || ""}\n${f.Size || ""}\n${f.Brand || ""}`,
      color: 16776960,
      fields: [
        { name: "Buyer:", value: buyer?.["Full Name"] || "Unknown", inline: false },
        { name: "Member WTB:", value: f["Member WTB ID"] || "", inline: true },
        { name: "Buyer ID:", value: buyer?.["Seller ID"] || "Unknown", inline: true },
        { name: "​", value: "​", inline: false },
        { name: "Payment Status:", value: f["Payment Status"] || "Unknown", inline: false }
      ]
    }]
  };
}

/* ---------------- running one ---------------- */

export function actionFields(source, keys) {
  const fields = new Set(["Fulfillment Status"]);

  for (const key of keys) {
    for (const field of ACTIONS[key]?.needs?.[source] || []) fields.add(field);
    for (const input of ACTIONS[key]?.inputs || []) if (input.prefill) fields.add(input.prefill);
  }

  if (source === "queue") fields.delete("Fulfillment Status");

  return [...fields];
}

// Which of a view's actions this record can use right now.
export function availableActions(source, keys, fields) {
  return keys.filter((key) => {
    const action = ACTIONS[key];
    if (!action || !action.sources.includes(source)) return false;
    if (action.kind === "link") return Boolean(rowLinks(source, fields)[key]);
    return !action.why(source, fields);
  });
}

// What the page needs to draw a button and its dialog.
export function publicActions() {
  return Object.fromEntries(
    Object.entries(ACTIONS).map(([key, a]) => [
      key,
      {
        label: a.label,
        kind: a.kind || (a.inputs ? "form" : "confirm"),
        upload: Boolean(a.upload),
        note: a.note || "",
        inputs: (a.inputs || []).map(({ name, label, type, required, accept, max, sources, options, showIf }) => ({ name, label, type, required: Boolean(required), accept, max, sources, options, showIf }))
      }
    ])
  );
}

// The dialog text for one record, filled in with its own values.
export async function describeAction(key, source, record, deps) {
  const action = ACTIONS[key];
  const f = record.fields;

  const described = {
    confirm: action.confirm ? action.confirm(source, f) : "",
    prefill: Object.fromEntries((action.inputs || []).filter((i) => i.prefill).map((i) => [i.name, f[i.prefill] ?? ""])),
    blocked: action.why(source, f),
    warn: action.warn ? action.warn(source, f) : "",
    options: [],
    selects: {}
  };

  // Choices that depend on the record (Cancel: where the pair can be, the shops).
  if (!described.blocked && action.describe) {
    const extra = await action.describe({ source, record, deps });
    described.prefill = { ...described.prefill, ...(extra.prefill || {}) };
    described.selects = extra.selects || {};
    if (extra.note) described.confirm = [described.confirm, extra.note].filter(Boolean).join(" · ");
    described.blocked = extra.blocked || "";
  }

  // Accept and Counter: the offers to choose from, as the store or buyer sees them.
  if (!described.blocked && action.options) {
    const { options, blocked } = await action.options({ source, record, deps });

    described.options = options.map(({ id, summary }) => ({ id, label: summary }));
    described.blocked = blocked || "";
  }

  return described;
}

export async function runAction({ key, source, record, input = {}, file = null, deps, actor = null }) {
  const action = ACTIONS[key];

  if (!action || action.kind === "link" || !action.sources.includes(source)) throw new ActionError("This button does not exist here.", 404);

  const blocked = action.why(source, record.fields);
  if (blocked) throw new ActionError(blocked);

  // A warning the page asked about: without the answer, nothing happens.
  const warning = action.warn ? action.warn(source, record.fields) : "";
  if (warning && input.confirmed_warning !== true) throw new ActionError(warning);

  for (const spec of action.inputs || []) {
    // A file is checked by the action itself, a choice against the live offers.
    if (spec.type === "file" || spec.type === "choice") continue;
    // A field the dialog did not show was not asked.
    if (spec.showIf && !Object.entries(spec.showIf).every(([name, values]) => values.includes(text(input[name])))) continue;
    if (spec.required && !text(input[spec.name])) throw new ActionError(`Fill in: ${spec.label}.`, 400);
  }

  return action.run({ source, record, input, file, deps, actor });
}

export { ActionError };
