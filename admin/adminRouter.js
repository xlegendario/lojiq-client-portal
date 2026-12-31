// admin/adminRouter.js
//
// The Lojiq Admin portal: the page on /admin and everything it calls under
// /api/admin: every Store Orders and Member WTBs tab, the filters, search, the
// side panel, and the buttons. What each button does lives in adminActions.js;
// every one goes through the action log.
//
// Nothing here trusts the browser for identity. Every /api/admin route but
// login needs the signed admin cookie; see adminAuth.js.

import express from "express";
import fs from "fs";
import path from "path";

import {
  COOKIE,
  SESSION_TTL_MS,
  authenticate,
  cookieHeader,
  createAttemptLimiter,
  parseUsers,
  readCookie,
  readSession,
  signSession
} from "./adminAuth.js";
import {
  PANELS,
  TABLES,
  UNIT_FIELDS,
  UNIT_PANEL,
  VIEWS,
  buildListFormula,
  fieldsFor,
  findView,
  formulaString,
  panelFields,
  publicViews,
  searchFormula,
  sortFieldFor
} from "./adminViews.js";
import { OFFER_FIELDS, consignorLabel, deadlineOf, deadlineTone } from "./consignorState.js";
import { NAME_MAX, SECTIONS, cleanFilters } from "./adminFilters.js";
import {
  ActionError,
  LINK_FIELDS,
  actionFields,
  availableActions,
  describeAction,
  publicActions,
  rowLinks,
  runAction
} from "./adminActions.js";
import { PaymentError, followRompslompPayments, loadOpenPayments, markPaidByBankTransfer } from "./adminPayments.js";
import { PayoutError, SHIPPING_FILTERS, exportPayouts, loadPayoutRows, loadPayouts, markUnitsPaid, payPayoutsViaMollie, payoutChannel, saveSellerIban } from "./adminPayouts.js";
import { MollieBusinessError, createMollieBusiness, mollieBusinessConfigured } from "./mollieBusiness.js";
import { createForwardingStore, mountForwarding } from "./adminForwarding.js";
import { createBolPagesStore, mountBolPages } from "./adminBolPages.js";
import { createExternalSalesStore, mountExternalSales } from "./adminExternalSales.js";
import { createMolliePayoutsStore, mountMolliePayouts } from "./adminMolliePayouts.js";
import { createPaymentsLog } from "./paymentsLog.js";
import { createCollectiveInvoicesStore, mountCollectiveInvoices } from "./adminCollectiveInvoices.js";
import { createSubscriptionsStore, mountSubscriptions } from "./adminSubscriptions.js";
import { createLabelInvoicesStore, createSendcloud, mountLabelInvoices } from "./adminLabelInvoices.js";
import { mountMarketplacePayouts } from "./marketplacePayouts.js";
import { createNordicPayouts } from "./nordicPayouts.js";
import { createPayoutFiles, createWoovinPayouts } from "./woovinPayouts.js";
import { createInboundScansStore, mountInboundScans } from "./adminInboundScans.js";
import { createInventoryStore, mountInventory } from "./adminInventory.js";
import { createPartnerStockStore, mountPartnerStock } from "./adminPartnerStock.js";
import { createConsignmentStockStore, mountConsignmentStock } from "./adminConsignmentStock.js";
import { createWtbMatchStore, mountWtbMatch } from "./adminWtbMatch.js";
import { createEarningsStore, mountEarnings } from "./adminEarnings.js";
import { createWtbPhoto } from "./wtbPhoto.js";
import { mountStockExport } from "./stockExport.js";
import { createPartnerDealsStore, mountPartnerDeals } from "./adminPartnerDeals.js";
import { createBrokerDealsStore, mountBrokerDeals } from "./adminBrokerDeals.js";
import { createSelfBilling, mountSelfBilling } from "./adminSelfBilling.js";
import { createPrivateStorage, createSelfBillingDocuments, mountSelfBillingDocuments } from "./selfBillingDocuments.js";
import { BUCKET as AGREEMENT_BUCKET, createSellerAgreements, mountSellerAgreements } from "./sellerAgreement.js";
import { createSupabaseRest } from "./externalSalesSync.js";
import { PayoutTermError, amsterdamDay, createArrivalLookup, createDeliveryLookup, createPayoutTerms, payoutWorkingDays, recordManualDelivery } from "./payoutDue.js";
import { createRompslomp } from "./externalSalesInvoicing.js";
import { createPurchaseExpense } from "./purchaseExpense.js";
import { mountAsiaDeal } from "./asiaDeal.js";
import { createReturns } from "./returns.js";
import { mountReturns } from "./adminReturns.js";
import { mountRompslompLinking } from "./adminRompslompLinking.js";
import { createRompslompWeb } from "./rompslompWeb.js";
import { NewOrderError, createNewOrder, listMerchants, lookupProduct } from "./adminNewOrder.js";

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());

const PAGE_SIZE = 50;
const CACHE_MS = 15_000;
const STORES_CACHE_MS = 10 * 60_000;

/* ---------------- values ---------------- */

// Lookups arrive as lists; a cell shows them as one value.
function flat(value) {
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => (item && typeof item === "object" ? item.name || item.url || "" : item))
      .filter((item) => item !== null && item !== undefined && item !== "");

    return parts.length ? parts.join(", ") : "";
  }

  if (value && typeof value === "object") return value.name || value.url || "";

  return value === null || value === undefined ? "" : value;
}

function number(value) {
  const first = Array.isArray(value) ? value.find((item) => item !== null && item !== "") : value;
  const n = typeof first === "number" ? first : Number(first);

  return Number.isFinite(n) && first !== "" && first !== undefined && first !== null ? n : null;
}

function attachmentUrl(value, thumb = false) {
  const first = Array.isArray(value) ? value[0] : null;

  if (!first) return "";

  return (thumb && (first.thumbnails?.small?.url || first.thumbnails?.large?.url)) || first.url || "";
}

// Only web addresses become links; anything else stays plain text.
function safeUrl(value) {
  const raw = text(flat(value));

  return /^https?:\/\//i.test(raw) ? raw : "";
}

function sellerLabel(unit, fields) {
  const name = text(flat(unit?.["Seller Company Name"])) || text(flat(unit?.["Seller Name"]));
  const id = text(flat(unit?.["Seller ID (Lookup)"])) || text(flat(fields?.["Seller ID (Lookup)"]));

  if (name && id) return `${name} (${id})`;

  return name || id;
}

// The Seller ID (SE-...) behind a row: the unit filling it, else the order.
export function rowSellerId(fields, unit) {
  return text(flat(unit?.["Seller ID (Lookup)"])) || text(flat(fields?.["Seller ID (Lookup)"]));
}

// One field, made ready for the page: { value, href? }.
// `couriers` maps a Seller ID to its preferred courier, for the courier column.
export function cellValue(spec, fields, unit, couriers) {
  switch (spec.type) {
    case "money":
    case "hours":
      return { value: number(fields[spec.field]) };

    case "image":
      return { value: attachmentUrl(fields[spec.field], true) };

    case "url": {
      const href = safeUrl(fields[spec.field]) || (spec.fallback ? attachmentUrl(fields[spec.fallback]) : "");
      return { value: href ? "Open" : "", href };
    }

    case "fixed":
      return { value: spec.value || "" };

    case "seller":
      return { value: sellerLabel(unit, fields) };

    case "courier":
      return { value: couriers?.get(rowSellerId(fields, unit)) || "" };

    case "unit":
      return { value: spec.unitType === "money" ? number(unit?.[spec.unitField]) : flat(unit?.[spec.unitField]) };

    default: {
      const cell = { value: flat(fields[spec.field]) };

      if (spec.link) {
        const href = safeUrl(fields[spec.link]);
        if (href) cell.href = href;
      }

      return cell;
    }
  }
}

/* ---------------- Airtable ---------------- */

function createAirtableReader({ token, baseId, fetchImpl }) {
  async function select(table, { formula = "", fields = [], sort = "", pageSize = PAGE_SIZE, offset = "", maxRecords = 0 } = {}) {
    const url = new URL(`https://api.airtable.com/v0/${baseId}/${encodeURIComponent(table)}`);

    if (formula) url.searchParams.set("filterByFormula", formula);
    for (const field of fields) url.searchParams.append("fields[]", field);
    if (sort) {
      url.searchParams.set("sort[0][field]", sort);
      url.searchParams.set("sort[0][direction]", "desc");
    }
    url.searchParams.set("pageSize", String(Math.min(pageSize, 100)));
    if (maxRecords) url.searchParams.set("maxRecords", String(maxRecords));
    if (offset) url.searchParams.set("offset", offset);

    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const message = data?.error?.message || data?.error?.type || `Airtable answered ${response.status}`;
      throw new Error(`${table}: ${message}`);
    }

    return { records: data.records || [], offset: data.offset || "" };
  }

  // Records by id, always inside the named table. Not .find(): that resolves
  // an id across the whole base and cannot tell which table it came from.
  async function byIds(table, ids, fields) {
    const unique = [...new Set(ids.filter((id) => /^rec[A-Za-z0-9]{14}$/.test(id)))];
    const out = new Map();

    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const { records } = await select(table, {
        formula: `OR(${chunk.map((id) => `RECORD_ID() = '${id}'`).join(",")})`,
        fields,
        pageSize: 100
      });

      for (const record of records) out.set(record.id, record.fields || {});
    }

    return out;
  }

  // One record, written. Only ever called from an action in adminActions.js,
  // after that action has read the record fresh and checked it may run.
  // typecast: a select option that does not exist yet is made, the way
  // typing it into the cell would (Returning, Troubled, a new Location).
  async function update(table, id, fields, { typecast = false } = {}) {
    const response = await fetchImpl(`https://api.airtable.com/v0/${baseId}/${encodeURIComponent(table)}/${id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(typecast ? { fields, typecast: true } : { fields }),
      signal: AbortSignal.timeout(30_000)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(`${table}: ${data?.error?.message || data?.error?.type || `Airtable answered ${response.status}`}`);
    }

    return data;
  }

  async function create(table, fields) {
    const response = await fetchImpl(`https://api.airtable.com/v0/${baseId}/${encodeURIComponent(table)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ fields }),
      signal: AbortSignal.timeout(30_000)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(`${table}: ${data?.error?.message || data?.error?.type || `Airtable answered ${response.status}`}`);
    }

    return data;
  }

  return { select, byIds, update, create };
}

/* ---------------- the router ---------------- */

/*
 * deps:
 *   usersJson       LOJIQ_ADMIN_USERS
 *   sessionSecret   LOJIQ_ADMIN_SECRET; without it and the users the portal stays off
 *   airtableToken, airtableBaseId
 *   audit           createAuditLog(...)
 *   savedFilters    createSavedFilters(...)
 *   services        { wmsBaseUrl, kickzBaseUrl, counterOffersSecret, kcPortalSecret,
 *                     discordUpdatesBaseUrl, deliveredWebhookUrl, mollieApiKey } for the buttons
 *   pageFile        private/admin.html
 *   supabaseUrl, serviceKey  for Forward Service (forwarding_log)
 */
export function createAdminPortal({ usersJson, sessionSecret, airtableToken, airtableBaseId, audit, savedFilters, services = {}, pageFile, supabaseUrl = "", serviceKey = "", fetchImpl = fetch, externalSalesSyncMs = 5 * 60_000, selfBillingSweepMs = 5 * 60_000, forwardInvoices = null }) {
  const router = express.Router();
  const users = parseUsers(usersJson);
  const enabled = Boolean(text(sessionSecret) && users.length);
  const airtable = createAirtableReader({ token: airtableToken, baseId: airtableBaseId, fetchImpl });
  const attempts = createAttemptLimiter();
  const cache = new Map();

  const storesCache = { store: { at: 0, names: [] }, all: { at: 0, names: [] } };

  const page = fs.existsSync(pageFile) ? fs.readFileSync(pageFile, "utf8") : "";

  function cached(key, load) {
    const hit = cache.get(key);

    if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise;

    const promise = load();
    cache.set(key, { at: Date.now(), promise });
    promise.catch(() => cache.delete(key));

    if (cache.size > 500) {
      for (const [candidate, value] of cache) {
        if (Date.now() - value.at > CACHE_MS) cache.delete(candidate);
      }
    }

    return promise;
  }

  function currentUser(req) {
    return enabled ? readSession(readCookie(req, COOKIE), sessionSecret, users) : null;
  }

  const noStore = (res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
  };

  /* ----- page ----- */

  router.get(["/admin", "/admin/"], (req, res) => {
    noStore(res);

    if (!enabled) {
      return res.status(503).type("text").send("The admin portal is not configured yet (LOJIQ_ADMIN_SECRET and LOJIQ_ADMIN_USERS).");
    }

    res.type("html").send(page);
  });

  /* ----- session ----- */

  // A browser form elsewhere cannot post JSON here with our cookie, but check
  // the origin as well so a cross-site request is refused outright.
  function sameOrigin(req) {
    const origin = text(req.headers.origin);

    if (!origin) return true;

    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  router.post("/api/admin/login", express.json({ limit: "10kb" }), async (req, res) => {
    noStore(res);

    if (!enabled) return res.status(503).json({ error: "The admin portal is not configured yet." });
    if (!sameOrigin(req)) return res.status(403).json({ error: "Not allowed" });

    const email = text(req.body?.email).toLowerCase();
    const password = String(req.body?.password ?? "");
    const key = `${req.ip}|${email}`;

    if (attempts.blocked(key)) {
      return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
    }

    const user = email && password ? authenticate(users, email, password) : null;

    if (!user) {
      attempts.fail(key);
      console.warn("[admin] failed login for", email || "(no email)", "from", req.ip);
      return res.status(401).json({ error: "E-mail or password is incorrect." });
    }

    attempts.reset(key);
    res.append("Set-Cookie", cookieHeader(req, signSession(user, sessionSecret), Math.floor(SESSION_TTL_MS / 1000)));
    audit.record({ actor: user, action: "login", details: { ip: req.ip } });

    res.json({ user: { email: user.email, name: user.name } });
  });

  router.post("/api/admin/logout", (req, res) => {
    noStore(res);

    const user = currentUser(req);

    res.append("Set-Cookie", cookieHeader(req, "", 0));
    if (user) audit.record({ actor: user, action: "logout" });

    res.json({ ok: true });
  });

  // Everything below needs a signed-in admin.
  router.use("/api/admin", (req, res, next) => {
    noStore(res);

    if (!enabled) return res.status(503).json({ error: "The admin portal is not configured yet." });

    const user = currentUser(req);

    if (!user) return res.status(401).json({ error: "Not signed in" });
    if (req.method !== "GET" && !sameOrigin(req)) return res.status(403).json({ error: "Not allowed" });

    req.admin = user;
    next();
  });

  // Forward Service: partner forwards in Supabase. Its own module and page
  // (admin/adminForwarding.js, private/admin-forwarding.html).
  mountForwarding(router, {
    store: createForwardingStore({ supabaseUrl, serviceKey, fetchImpl }),
    audit,
    callWms: (pathName, body) => deps.callWms(pathName, body),
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-forwarding.html") : "",
    forwardInvoices
  });

  // bol pages: offers the bol sync refused because bol's page is another
  // shoe or size (admin/adminBolPages.js, private/admin-bol-pages.html).
  const bolPages = createBolPagesStore({ supabaseUrl, serviceKey, fetchImpl });

  mountBolPages(router, {
    store: bolPages,
    audit,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-bol-pages.html") : ""
  });

  // The self-billing purchase invoice for any unit we bought
  // (admin/adminSelfBilling.js, admin/selfBillingPdf.js). Made before
  // External Sales, which attaches it to the purchases it books.
  const selfBilling = createSelfBilling({ airtable });

  mountSelfBilling(router, { store: selfBilling, internalSecret: services.counterOffersSecret });

  // Every purchase's document, made once and kept in Supabase; a sweep makes
  // it for each new unit, whichever flow made the unit
  // (admin/selfBillingDocuments.js, private/admin-self-billing.html).
  const selfBillingDocuments = createSelfBillingDocuments({
    db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }),
    storage: createPrivateStorage({ supabaseUrl, serviceKey, fetchImpl }),
    selfBilling,
    airtable
  });

  mountSelfBillingDocuments(router, {
    store: selfBillingDocuments,
    internalSecret: services.counterOffersSecret,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-self-billing.html") : ""
  });

  // The Seller Registration Agreement, asked for by the Kickz Caviar portal
  // once a new seller has linked Discord (admin/sellerAgreement.js).
  mountSellerAgreements(router, {
    store: createSellerAgreements({
      airtable,
      db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }),
      storage: createPrivateStorage({ supabaseUrl, serviceKey, bucket: AGREEMENT_BUCKET, fetchImpl })
    }),
    internalSecret: services.counterOffersSecret
  });

  if (selfBillingDocuments.configured && selfBillingSweepMs > 0) {
    setInterval(() => selfBillingDocuments.sweep()
      .then((r) => { if (r.made || r.failed) console.log(`[self-billing] sweep: ${r.made} made, ${r.failed} failed of ${r.checked} recent units`); })
      .catch((err) => console.error("[self-billing] sweep failed:", err.message)), selfBillingSweepMs).unref();
  }

  // External Sales: deals, parcels, money and checks, in Supabase
  // (admin/adminExternalSales.js, admin/externalSalesSync.js,
  // private/admin-external-sales.html).
  /* The Kickz Caviar portal, which owns a consignor and his stock. */
  const tellKickz = (pathName, body) => {
    const base = service(services.kickzBaseUrl);

    if (!base || !text(services.counterOffersSecret)) {
      throw new Error("Kickz Caviar is not configured on this service.");
    }

    return post(`${base}${pathName}`, body, { "x-kc-secret": services.counterOffersSecret });
  };

  const externalSalesStore = createExternalSalesStore({
    airtable,
    tellKickz,
    supabaseUrl,
    serviceKey,
    callWms: (pathName, body) => deps.callWms(pathName, body),
    rompslompToken: services.rompslompToken,
    rompslompCompanyId: services.rompslompCompanyId,
    sendMail: services.sendInvoiceMail || null,
    mailFrom: services.invoiceMailFrom,
    replyTo: services.invoiceReplyTo,
    mollieApiKey: services.mollieApiKey,
    paymentWebhookUrl: services.mollieWebhookUrl,
    paymentRedirectUrl: services.externalPaymentRedirectUrl,
    selfBilling,
    // Created further down; only called once a pair is cancelled.
    returnsFlow: () => returns,
    fetchImpl
  });

  mountExternalSales(router, {
    store: externalSalesStore,
    audit,
    internalSecret: services.counterOffersSecret,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-external-sales.html") : ""
  });

  // Mollie payouts: what ING paid out, split into the payments in it and the
  // invoices behind them (admin/adminMolliePayouts.js,
  // private/admin-mollie-payouts.html).
  const molliePayoutsStore = createMolliePayoutsStore({
    airtable,
    db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }),
    token: services.mollieReportingToken,
    profileId: services.mollieProfileId,
    fetchImpl
  });
  mountMolliePayouts(router, {
    store: molliePayoutsStore,
    audit,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-mollie-payouts.html") : ""
  });

  // Collective invoices for self-billing stores: a month of pairs on one
  // Rompslomp invoice per VAT route (admin/adminCollectiveInvoices.js,
  // private/admin-collective-invoices.html).
  mountCollectiveInvoices(router, {
    store: createCollectiveInvoicesStore({
      airtable,
      rompslomp: createRompslomp({ token: services.rompslompToken, companyId: services.rompslompCompanyId || undefined, fetchImpl })
    }),
    audit,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-collective-invoices.html") : ""
  });

  // Label invoices: the labels we paid for a store, on to it once a month.
  // Same page, Labels tab (admin/adminLabelInvoices.js); Open Payments reads
  // the Label Invoices table.
  mountLabelInvoices(router, {
    store: createLabelInvoicesStore({
      airtable,
      rompslomp: createRompslomp({ token: services.rompslompToken, companyId: services.rompslompCompanyId || undefined, fetchImpl }),
      sendcloud: createSendcloud({ publicKey: services.sendcloudPublicKey, secretKey: services.sendcloudSecretKey, fetchImpl })
    }),
    audit
  });

  // Subscriptions: monthly services, invoiced and mailed by themselves once
  // the first month is approved (admin/adminSubscriptions.js,
  // private/admin-subscriptions.html).
  const subscriptions = createSubscriptionsStore({
    airtable,
    rompslomp: createRompslomp({ token: services.rompslompToken, companyId: services.rompslompCompanyId || undefined, fetchImpl }),
    sendMail: services.sendInvoiceMail || null,
    mailFrom: services.invoiceMailFrom || "",
    replyTo: services.invoiceReplyTo || ""
  });
  mountSubscriptions(router, {
    store: subscriptions,
    audit,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-subscriptions.html") : ""
  });
  if (enabled && services.rompslompToken && externalSalesSyncMs > 0) {
    const tick = () => subscriptions.run()
      .then((out) => { if (out.made.length || out.invoiced.length || out.mailed.length || out.errors.length) console.log("[subscriptions]", JSON.stringify(out)); })
      .catch((err) => console.error("[subscriptions]", err.message));
    // Not right at the start: during a deploy the old service still runs.
    setTimeout(tick, 5 * 60_000).unref?.();
    setInterval(tick, 60 * 60_000).unref?.();
  }

  // Inbound Scans: what came out of every scanned parcel, by tracking number
  // (admin/adminInboundScans.js, private/admin-inbound-scans.html).
  mountInboundScans(router, {
    store: createInboundScansStore({
      airtable,
      db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl })
    }),
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-inbound-scans.html") : ""
  });

  // Inventory: the pairs we own ourselves, and what is in the way of selling
  // them (admin/adminInventory.js, private/admin-inventory.html).
  const inventory = createInventoryStore({ airtable, baseId: airtableBaseId });

  mountInventory(router, {
    store: inventory,
    audit,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-inventory.html") : ""
  });

  /*
   * Returns and Troubled Stock (admin/returns.js, admin/adminReturns.js,
   * private/admin-returns.html): every pair that came off a sale, the Cancel
   * button on Store Orders and Member WTBs, and the WMS scan that closes it.
   */
  const returnsRompslomp = createRompslomp({ token: services.rompslompToken, companyId: services.rompslompCompanyId || undefined, fetchImpl });
  const returns = createReturns({
    db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }),
    airtable,
    rompslomp: returnsRompslomp,
    purchases: returnsRompslomp.configured
      ? createPurchaseExpense({
        rompslomp: returnsRompslomp,
        forCompany: (companyId) => createRompslomp({ token: services.rompslompToken, companyId, fetchImpl })
      })
      : null,
    locations: () => locationOptions(),
    // A consignor's pair back in his stock, and him told not to ship it.
    returnToConsignor: (body) => tellKickz("/api/internal/broker/pair-returned", body),
    // A cancelled order's consignor and Sendcloud labels, through the WMS.
    orderNotice: (body) => {
      if (!service(services.wmsBaseUrl) || !text(services.counterOffersSecret)) throw new Error("The WMS is not configured on this service.");
      return post(`${service(services.wmsBaseUrl)}/api/internal/order-decision`, body, { "x-kc-secret": services.counterOffersSecret });
    }
  });

  /*
   * The after-order service (stockx-autobid-system backend): StockX or GOAT
   * cancelled the pair we bought for a store order. Same as the Cancel button
   * with "Keep the order" and "Marketplace cancelled our purchase": the store
   * invoice is credited, the unit voided, the purchase credited in Rompslomp
   * and the order goes back to Outsource for a new pair.
   */
  const MARKETPLACE_CANCELLABLE = ["StockX Processing", "GOAT Processing", "Allocated", "Found", "Found & Tracked"];
  router.post("/api/internal/marketplace-cancel", express.json({ limit: "10kb" }), async (req, res) => {
    if (!text(services.counterOffersSecret) || text(req.headers["x-kc-secret"]) !== text(services.counterOffersSecret)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const recordId = text(req.body?.record_id);
    if (!/^rec\w{14}$/.test(recordId)) return res.status(400).json({ error: "record_id is missing" });

    try {
      const found = await airtable.byIds(TABLES.store, [recordId], ["Order ID", "Fulfillment Status"]);
      const fields = found.get(recordId);
      if (!fields) return res.status(404).json({ error: "That order no longer exists." });
      const status = text(fields["Fulfillment Status"]);
      if (!MARKETPLACE_CANCELLABLE.includes(status)) {
        return res.status(409).json({ error: `${text(fields["Order ID"])} is ${status || "without a status"}; only an order waiting for its marketplace pair is cancelled this way.` });
      }

      const out = await returns.cancelOrder({
        table: "store",
        recordId,
        input: { order_action: "keep", shipped: "not_shipped", held: "marketplace_cancelled", reason: text(req.body?.reason).slice(0, 300) },
        by: "After Order Service"
      });
      res.json({ ok: true, return_number: out.return_number ? `RET-${out.return_number}` : "", message: out.message, log: out.log, todos: out.todos.map((t) => t.text) });
    } catch (err) {
      const status = Number(err?.status) || 500;
      if (status >= 500) console.error("[marketplace-cancel]", recordId, err.message);
      res.status(status).json({ error: err.message });
    }
  });

  // The Location choices, from the schema; empty when the token may not read it.
  async function locationOptions() {
    const response = await fetchImpl(`https://api.airtable.com/v0/meta/bases/${airtableBaseId}/tables`, {
      headers: { Authorization: `Bearer ${airtableToken}` },
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) return [];
    const data = await response.json().catch(() => ({}));
    const table = (data.tables || []).find((t) => t.name === TABLES.units);
    const field = (table?.fields || []).find((f) => f.name === "Location");
    return (field?.options?.choices || []).map((c) => text(c.name)).filter(Boolean);
  }

  // Woovin payouts: the payout PDF in, every sale invoiced, credited or
  // cancelled, the fees as an expense and all of it settled on Kruisposten
  // (admin/woovinPayouts.js). Nordic Sneakers the same way, its payouts read
  // from its API (admin/nordicPayouts.js). One page for both, the platform is
  // picked there (private/admin-marketplace-payouts.html).
  const woovinPayouts = createWoovinPayouts({
    airtable,
    rompslomp: returnsRompslomp,
    woovinToken: services.woovinToken,
    returnsFlow: () => returns,
    closedUntil: services.booksClosedUntil || undefined,
    files: createPayoutFiles({ supabaseUrl, serviceKey, fetchImpl }),
    fetchImpl
  });
  const nordicPayouts = createNordicPayouts({
    airtable,
    rompslomp: returnsRompslomp,
    nordicKey: services.nordicKey,
    returnsFlow: () => returns,
    closedUntil: services.booksClosedUntil || undefined,
    files: createPayoutFiles({
      supabaseUrl, serviceKey, fetchImpl,
      bucket: "nordic-payouts",
      nameOf: (id) => `nordic-payout-${id}.pdf`,
      numberOf: /^nordic-payout-([0-9a-f]{8})\.pdf$/
    }),
    fetchImpl
  });
  mountMarketplacePayouts(router, {
    platforms: {
      woovin: { label: "Woovin", store: woovinPayouts },
      nordic: { label: "Nordic Sneakers", store: nordicPayouts }
    },
    audit,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-marketplace-payouts.html") : ""
  });
  // The list of payouts read once after start, so the first visit is quick.
  setTimeout(() => woovinPayouts.warm(), 30_000).unref();

  mountReturns(router, {
    returns,
    audit,
    internalSecret: services.counterOffersSecret,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-returns.html") : ""
  });

  /*
   * Rompslomp payments linked to their documents through the web app, as the
   * bot user (admin/rompslompLinking.js, rompslompWeb.js). The API cannot
   * link; only what is certain is linked, the rest is Dario's list.
   */
  mountRompslompLinking(router, {
    deps: {
      rompslomp: returnsRompslomp,
      web: createRompslompWeb({ email: process.env.ROMPSLOMP_WEB_EMAIL || "", password: process.env.ROMPSLOMP_WEB_PASSWORD || "", fetchImpl }),
      airtable,
      goatRefunds: text(process.env.GOAT_CANCEL_MODE).toLowerCase() === "live",
      // The Mollie Business Account's lines are written to Rompslomp first (admin/mollieRompslompSync.js).
      mollie: mollieBusinessConfigured() ? createMollieBusiness({ fetchImpl }) : null,
      // Mollie payouts booked through Kruisposten (admin/molliePayoutBooking.js).
      molliePayouts: molliePayoutsStore.configured ? { store: molliePayoutsStore, mollie: molliePayoutsStore.mollie } : null
    },
    db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }),
    internalSecret: services.counterOffersSecret,
    audit,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-rompslomp-linking.html") : "",
    daily: true
  });

  // Partner Stock: what a partner keeps here that is not ours until it sells
  // (admin/adminPartnerStock.js, private/admin-partner-stock.html). Kept out
  // of Inventory, which is everything that DID become ours.
  const partnerStock = createPartnerStockStore({
    db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }),
    airtable
  });

  mountPartnerStock(router, {
    store: partnerStock,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-partner-stock.html") : ""
  });

  /*
   * Deals: one buyer, several pairs, bought from consignors as the deal is
   * made (admin/adminBrokerDeals.js, private/admin-deals.html).
   *
   * The deal is an External Sale with a negotiation in front of it, so
   * everything after the last pair is agreed - invoice, payment, parcels,
   * crediting - is the machinery that is already there. Only the round
   * with the consignor is new, and that belongs to the KC portal.
   */
  const brokerDeals = createBrokerDealsStore({
    db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }),
    airtable,

    // Confirming a deal buys pairs off a partner or a consignor, and a
    // purchase that never reaches Rompslomp leaves the sale's stock
    // correction taking out stock that was never put in.
    bookPurchases: (id) => externalSalesStore.bookPurchases(id),

    tellKickz,

    // Read when a deal is opened, not now: `service` is assigned further
    // down the file.
    signupUrl: () => {
      const base = service(services.kickzBaseUrl);
      return base ? `${base}/signup` : "";
    }
  });

  // No page of its own: the deals being made are the Draft tab of External
  // Sales, which is where they turn into a sale.
  mountBrokerDeals(router, { store: brokerDeals, audit });

  // Consignment Stock: what consignors hold for us, and for how much
  // (admin/adminConsignmentStock.js, private/admin-consignment-stock.html).
  // Not ours until we buy it, so it is its own screen rather than Inventory.
  const consignmentStock = createConsignmentStockStore({
    db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }),
    airtable,

    /*
     * Offering from this screen makes a deal with one pair on it. The
     * round itself is the KC portal's, unchanged, and the deal is where
     * everything after it happens - so there is one road, not two.
     */
    deals: brokerDeals
  });

  mountConsignmentStock(router, {
    store: consignmentStock,
    audit,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-consignment-stock.html") : ""
  });

  /*
   * WTB Match: a want-to-buy pasted in, against all three shelves at once
   * (admin/adminWtbMatch.js, admin/wtbMatch.js, private/admin-wtb-match.html).
   *
   * It reads nothing of its own - it asks the three stores above, which
   * already hold their rows for a few minutes, so a round of matching costs
   * no calls of its own.
   */
  mountWtbMatch(router, {
    store: createWtbMatchStore({
      inventory,
      consignmentStock,
      partnerStock,
      airtable,
      // Off until ANTHROPIC_API_KEY is on the service; everything else works
      // exactly as it did without it.
      photo: createWtbPhoto({
        apiKey: process.env.ANTHROPIC_API_KEY,
        model: process.env.WTB_PHOTO_MODEL || undefined
      })
    }),
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-wtb-match.html") : ""
  });

  /*
   * Earnings: what the three channels earned, and when
   * (admin/adminEarnings.js, admin/earnings.js, private/admin-earnings.html).
   *
   * Reads Airtable for the pairs that went out as a store order or a
   * Member WTB - the profit is worked out there, per unit - and Supabase
   * for the external sales, where it is worked out from the deal.
   */
  mountEarnings(router, {
    store: createEarningsStore({
      airtable,
      db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl })
    }),
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-earnings.html") : ""
  });

  // Export: the three stock screens as one Excel file or CSV
  // (admin/stockExport.js). Read through the same lists the screens use.
  mountStockExport(router, {
    stores: { inventory, partner: partnerStock, consignment: consignmentStock }
  });

  // Partner Deals: the offers a partner has out, and the counters that come
  // back (admin/adminPartnerDeals.js, private/admin-partner-deals.html).
  // Answering goes back through the KC portal, which owns the round.
  const partnerDeals = createPartnerDealsStore({
    db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }),
    airtable,

    tellKickz: (pathName, body) => {
      const base = service(services.kickzBaseUrl);

      if (!base || !text(services.counterOffersSecret)) {
        throw new Error("Kickz Caviar is not configured on this service.");
      }

      return post(`${base}${pathName}`, body, { "x-kc-secret": services.counterOffersSecret });
    }
  });

  mountPartnerDeals(router, {
    store: partnerDeals,
    audit,
    pageFile: pageFile ? path.join(path.dirname(pageFile), "admin-partner-deals.html") : ""
  });

  // unref: the timer never keeps the process (or a test) alive on its own.
  if (enabled && externalSalesStore.configured && externalSalesSyncMs > 0) {
    // Every ten minutes: which invoices Rompslomp now has as paid (block 5).
    const payTick = () => externalSalesStore.checkPayments()
      .then((out) => { if (out.changed.length || out.errors.length) console.log("[external sales payments]", JSON.stringify(out)); })
      .catch((err) => console.error("[external sales payments]", err.message));
    setTimeout(payTick, 45_000).unref?.();
    setInterval(payTick, externalSalesSyncMs * 2).unref?.();
  }

  /*
   * Once a day, from 07:00 Amsterdam time: purchases Make booked after the
   * pair's return had already said it was not owed are credited
   * (returns.settleLatePurchases). Checked hourly so a restart cannot skip a day.
   */
  if (enabled && returnsRompslomp.configured && externalSalesSyncMs > 0) {
    let lastDay = "";
    const lateTick = () => {
      const [day, hour] = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam", dateStyle: "short", timeStyle: "short" }).format(new Date()).split(" ");
      if (day === lastDay || Number(hour.slice(0, 2)) < 7) return;
      lastDay = day;
      returns.settleLatePurchases()
        .then((out) => console.log("[returns late purchases]", JSON.stringify({ checked: out.checked, settled: out.settled, waiting: out.waiting.length, errors: out.errors })))
        .catch((err) => console.error("[returns late purchases]", err.message));
    };
    setTimeout(lateTick, 90_000).unref?.();
    setInterval(lateTick, 60 * 60_000).unref?.();
  }

  /*
   * Counts for the sidebar, every tab at once.
   *
   * Measured on 17-09-2026: counting a tab costs one Airtable call per 100
   * rows. Most tabs are one to six calls. Store Orders General (12,500 rows,
   * 126 calls, 32 s), Fulfilled (3,600) and Delivered (3,100) are archives
   * that only grow, so they get no count rather than slowing everything down.
   *
   * Computed at most every five minutes and only while someone has the admin
   * open; the page asks after it has drawn, so it never waits on this.
   *
   * CHANGED - Airtable allows five requests a second per base, shared with
   * the portal, the WMS and every sync. The first version counted Open
   * Payments and Payouts by loading them in full and fired its calls as fast
   * as they came back: 81 calls in 11 seconds, peaking at 13 a second, every
   * two minutes. Now the tabs are counted at two calls a second at most, and
   * Open Payments and Payouts show the count from the last time their own tab
   * was loaded (not loaded yet means no count yet).
   */
  const UNCOUNTED = new Set(["store/general", "store/fulfilled", "store/delivered"]);
  const COUNTS_MS = 300_000;
  const COUNT_CALL_GAP_MS = 500;
  const lastMoneyCounts = {};
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const forwardingCounts = createForwardingStore({ supabaseUrl, serviceKey, fetchImpl });
  let countsCache = { at: 0, promise: null };

  async function countView(view) {
    let offset = "";
    let total = 0;
    let calls = 0;

    do {
      const page = await airtable.select(TABLES[view.source], {
        formula: buildListFormula(view, {}),
        fields: view.exclude ? listFields(view) : ["Fulfillment Status"],
        pageSize: 100,
        offset
      });

      total += view.exclude ? page.records.filter((record) => !view.exclude(record.fields || {})).length : page.records.length;
      offset = page.offset;
      calls += 1;

      await pause(COUNT_CALL_GAP_MS);
    } while (offset && calls < 20);

    return offset ? null : total;
  }

  async function loadCounts() {
    const tabs = {};

    // One after another: a burst of parallel calls would eat into the
    // Airtable rate limit everything else on this base shares.
    for (const view of VIEWS) {
      const key = `${view.section}/${view.key}`;
      if (UNCOUNTED.has(key)) continue;

      try {
        tabs[key] = await countView(view);
      } catch (err) {
        console.error("[admin] count failed:", key, err.message);
      }
    }

    Object.assign(tabs, lastMoneyCounts);

    if (externalSalesStore.configured) {
      try {
        const sales = await externalSalesStore.counts();
        tabs["external/pending"] = sales.pending;
        tabs["external/ready"] = sales.ready;
        tabs["external/checks"] = sales.checks;
      } catch (err) {
        console.error("[admin] external sales counts failed:", err.message);
      }
    }

    if (forwardingCounts.configured) {
      try {
        const forwards = await forwardingCounts.counts();
        tabs["forwarding/awaiting_label"] = forwards.awaiting_label;
        tabs["forwarding/ready_to_ship"] = forwards.ready_to_ship;
        tabs["forwarding/shipped"] = forwards.shipped;
        tabs["money/forwarding_payments"] = forwards.unpaid;
      } catch (err) {
        console.error("[admin] forwarding counts failed:", err.message);
      }

      try {
        tabs["marketplaces/bol_pages"] = (await bolPages.counts()).blocked;
      } catch (err) {
        console.error("[admin] bol page counts failed:", err.message);
      }
    }

    // Units whose status contradicts what happened. Fourteen Airtable calls,
    // and the store holds the answer for a few minutes after.
    try {
      tabs["warehouse/inventory_checks"] = (await inventory.count()).checks;
    } catch (err) {
      console.error("[admin] inventory counts failed:", err.message);
    }

    // One Supabase read; nothing on the Airtable rate limit.
    try {
      tabs["warehouse/partner_stock"] = (await partnerStock.count()).in_stock;
    } catch (err) {
      console.error("[admin] partner stock counts failed:", err.message);
    }

    // Counters sitting on the partner, which is the one count he wants to
    // see from anywhere in the portal.
    try {
      tabs["partner/deals_yours"] = (await partnerDeals.count()).yours;
    } catch (err) {
      console.error("[admin] partner deals counts failed:", err.message);
    }

    // And the deals being made: how many are waiting on him, which is what
    // the Draft tab is for.
    try {
      tabs["external/draft"] = (await brokerDeals.count()).yours;
    } catch (err) {
      console.error("[admin] broker deals counts failed:", err.message);
    }

    return { tabs, at: new Date().toISOString() };
  }

  router.get("/api/admin/counts", async (req, res) => {
    if (!countsCache.promise || Date.now() - countsCache.at > COUNTS_MS || req.query.fresh) {
      countsCache = { at: Date.now(), promise: loadCounts() };
      countsCache.promise.catch(() => { countsCache = { at: 0, promise: null }; });
    }

    try {
      res.json(await countsCache.promise);
    } catch (err) {
      console.error("[admin] counts failed:", err.message);
      res.status(502).json({ error: "Could not count the tabs." });
    }
  });

  router.get("/api/admin/me", (req, res) => {
    res.json({ user: { email: req.admin.email, name: req.admin.name }, views: publicViews(), actions: publicActions() });
  });

  // Every store that can have store orders, for the Store Name filter: Order
  // Intake API or Both. Blank counts as API, as it does in the client portal;
  // a Manual store only ever has Member WTBs.
  router.get("/api/admin/stores", async (req, res) => {
    try {
      // Open Payments also covers Manual stores, whose want-to-buys are billed too.
      const kind = req.query.all === "1" ? "all" : "store";
      const entry = storesCache[kind];

      if (Date.now() - entry.at > STORES_CACHE_MS) {
        const names = new Set();
        let offset = "";

        do {
          const page = await airtable.select(TABLES.merchants, {
            formula: kind === "all" ? "" : `LOWER(TRIM({Order Intake} & '')) != 'manual'`,
            fields: ["Store Name"],
            pageSize: 100,
            offset
          });

          for (const record of page.records) {
            const name = text(record.fields?.["Store Name"]);
            if (name) names.add(name);
          }

          offset = page.offset;
        } while (offset);

        entry.at = Date.now();
        entry.names = [...names].sort((a, b) => a.localeCompare(b));
      }

      res.json({ stores: entry.names });
    } catch (err) {
      console.error("[admin] stores failed:", err.message);
      res.status(502).json({ error: "Could not load the stores from Airtable." });
    }
  });

  async function unitsFor(records) {
    const ids = records.map((record) => (record.fields?.["Linked Inventory Unit"] || [])[0]).filter(Boolean);

    if (!ids.length) return new Map();

    try {
      return await airtable.byIds(TABLES.units, ids, UNIT_FIELDS);
    } catch (err) {
      // A missing seller column is not worth an empty tab.
      console.error("[admin] units failed:", err.message);
      return new Map();
    }
  }

  // These four ship out of our own warehouse and route as Dutch whatever their
  // record says - the same list the label request embed and client portal keep.
  const FORCED_NL_SELLERS = ["SE-00455", "SE-00781", "SE-00309", "SE-00537"];
  const routingCache = { at: 0, byCountry: new Map() };

  // Seller ID -> Preferred Courier, read the way the label request embed does:
  // seller, country, Label Request Routing. Only for a tab with the column.
  // Non-fatal: a failed read leaves the column on a dash, never the tab empty.
  async function couriersFor(view, records, units) {
    const out = new Map();

    if (!view.columns.some((column) => column.type === "courier")) return out;

    try {
      const sellerIds = [...new Set(records.map((record) => {
        const fields = record.fields || {};
        return rowSellerId(fields, units.get((fields["Linked Inventory Unit"] || [])[0]));
      }).filter((id) => /^SE-\d{3,6}$/.test(id)))];

      if (!sellerIds.length) return out;

      if (Date.now() - routingCache.at > 10 * 60_000) {
        const { records: routes } = await airtable.select("Label Request Routing", {
          fields: ["Country Code", "Preferred Courier"],
          pageSize: 100
        });

        routingCache.byCountry = new Map(routes.map((route) => [
          text(flat(route.fields?.["Country Code"])).trim(),
          text(flat(route.fields?.["Preferred Courier"]))
        ]));
        routingCache.at = Date.now();
      }

      const countryBySeller = new Map(FORCED_NL_SELLERS.map((id) => [id, "NL"]));
      const toRead = sellerIds.filter((id) => !countryBySeller.has(id));

      for (let i = 0; i < toRead.length; i += 50) {
        const { records: sellers } = await airtable.select("Sellers Database", {
          formula: `OR(${toRead.slice(i, i + 50).map((id) => `TRIM({Seller ID} & '') = ${formulaString(id)}`).join(",")})`,
          fields: ["Seller ID", "Country Code"],
          pageSize: 100
        });

        for (const seller of sellers) {
          countryBySeller.set(text(flat(seller.fields?.["Seller ID"])), text(flat(seller.fields?.["Country Code"])).trim());
        }
      }

      for (const id of sellerIds) {
        const courier = routingCache.byCountry.get(countryBySeller.get(id));
        if (courier) out.set(id, courier);
      }
    } catch (err) {
      console.error("[admin] couriers failed:", err.message);
    }

    return out;
  }

  // Order -> where its consignors stand. Non-fatal, like the couriers: a
  // failed read leaves a dash. An order that has its pair needs no answer.
  async function consignorsFor(view, records) {
    const out = new Map();

    if (!view.consignors) return out;

    const open = records.filter((record) => !(record.fields?.["Linked Inventory Unit"] || []).length);

    try {
      const offers = await airtable.byIds(
        TABLES.offers,
        open.flatMap((record) => record.fields?.["Linked Seller Offers"] || []),
        OFFER_FIELDS
      );

      for (const record of open) {
        const ids = record.fields?.["Linked Seller Offers"] || [];

        out.set(record.id, consignorLabel(record.fields || {}, ids.map((id) => offers.get(id)).filter(Boolean)));
      }
    } catch (err) {
      console.error("[admin] consignors failed:", err.message);
    }

    return out;
  }

  router.get("/api/admin/list", async (req, res) => {
    const view = findView(text(req.query.section), text(req.query.view));

    if (!view) return res.status(404).json({ error: "Unknown tab" });

    // ?store=A&store=B, with store_mode=exclude to leave those out instead.
    const filters = {
      stores: [].concat(req.query.store || []).map(text),
      storeMode: req.query.store_mode === "exclude" ? "exclude" : "include",
      buyer: text(req.query.buyer),
      search: text(req.query.q)
    };
    const offset = text(req.query.offset);
    const key = JSON.stringify([view.section, view.key, filters, offset]);

    try {
      const data = await cached(key, async () => {
        const page = await airtable.select(TABLES[view.source], {
          formula: buildListFormula(view, filters),
          fields: listFields(view),
          sort: sortFieldFor(view),
          // A tab that leaves rows out after reading asks for more per page.
          pageSize: view.exclude ? 100 : PAGE_SIZE,
          offset
        });

        if (view.exclude) page.records = page.records.filter((record) => !view.exclude(record.fields || {}));

        const units = view.source === "queue" ? new Map() : await unitsFor(page.records);
        const couriers = await couriersFor(view, page.records, units);
        const consignors = await consignorsFor(view, page.records);

        return {
          rows: page.records.map((record) => {
            const fields = record.fields || {};
            const unit = units.get((fields["Linked Inventory Unit"] || [])[0]);
            const cells = {};

            for (const column of view.columns) cells[column.key] = cellValue(column, fields, unit, couriers);

            if (view.consignors) {
              const label = consignors.get(record.id) || "";
              const at = deadlineOf(fields);

              cells.consignor = { value: label };
              cells.deadline = { value: at === null ? "" : new Date(at).toISOString(), tone: deadlineTone(fields, label) };
            }

            return {
              id: record.id,
              cells,
              actions: availableActions(view.source, view.actions, fields),
              links: view.actions.length ? rowLinks(view.source, fields) : {}
            };
          }),
          next_offset: page.offset
        };
      });

      res.json(data);
    } catch (err) {
      console.error("[admin] list failed:", view.section, view.key, err.message);

      // Airtable forgets an offset after a few minutes; say so plainly.
      if (/offset/i.test(err.message)) {
        return res.status(409).json({ error: "This list changed or expired. Refresh to start from the top." });
      }

      res.status(502).json({ error: "Could not load this list from Airtable.", details: err.message });
    }
  });

  /* ----- saved filters ----- */

  router.get("/api/admin/filters", async (req, res) => {
    const section = text(req.query.section);

    if (!SECTIONS.includes(section)) return res.status(400).json({ error: "Unknown section" });
    if (!savedFilters?.configured) return res.json({ filters: [], available: false });

    try {
      const rows = await savedFilters.list(section);

      // Your own first, then everyone else's; each alphabetical.
      rows.sort((a, b) =>
        Number(b.owner_email === req.admin.email) - Number(a.owner_email === req.admin.email) ||
        a.name.localeCompare(b.name)
      );

      res.json({
        available: true,
        filters: rows.map(({ owner_email: ownerEmail, ...row }) => ({ ...row, mine: ownerEmail === req.admin.email }))
      });
    } catch (err) {
      console.error("[admin] filters failed:", err.message);
      res.status(502).json({ error: "Could not load the saved filters." });
    }
  });

  router.post("/api/admin/filters", async (req, res) => {
    const section = text(req.body?.section);
    const name = text(req.body?.name).replace(/\s+/g, " ");

    if (!SECTIONS.includes(section)) return res.status(400).json({ error: "Unknown section" });
    if (!name) return res.status(400).json({ error: "Give the filter a name." });
    if (name.length > NAME_MAX) return res.status(400).json({ error: `Keep the name under ${NAME_MAX} characters.` });
    if (!savedFilters?.configured) return res.status(503).json({ error: "Saved filters are not available yet." });

    try {
      const saved = await savedFilters.save({
        owner: req.admin,
        section,
        name,
        filters: cleanFilters(section, req.body?.filters)
      });

      audit.record({ actor: req.admin, action: "save filter", source: section, label: name, details: saved.filters });

      res.json({ filter: { ...saved, mine: true } });
    } catch (err) {
      console.error("[admin] save filter failed:", err.message);
      res.status(502).json({ error: "Could not save the filter." });
    }
  });

  router.delete("/api/admin/filters/:id", async (req, res) => {
    const id = text(req.params.id);

    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "Unknown filter" });
    if (!savedFilters?.configured) return res.status(503).json({ error: "Saved filters are not available yet." });

    try {
      const deleted = await savedFilters.remove({ owner: req.admin, id });

      if (!deleted) return res.status(403).json({ error: "You can only delete your own filters." });

      audit.record({ actor: req.admin, action: "delete filter", details: { id } });
      res.json({ ok: true });
    } catch (err) {
      console.error("[admin] delete filter failed:", err.message);
      res.status(502).json({ error: "Could not delete the filter." });
    }
  });

  // The search bar at the top: orders and want-to-buys at once.
  router.get("/api/admin/search", async (req, res) => {
    const query = text(req.query.q);

    if (query.length < 2) return res.json({ results: [] });

    const sources = [
      { section: "store", source: "store", table: TABLES.store, id: "Order ID", title: "Shopify Product Name", sub: ["Store Name", "Size", "Fulfillment Status"], sort: "Order Date" },
      { section: "mwtb", source: "mwtb", table: TABLES.mwtb, id: "Member WTB ID", title: "Product Name", sub: ["Buyer Name", "Size", "Fulfillment Status"], sort: "Date" }
    ];

    try {
      const groups = await cached(`search:${query.toLowerCase()}`, () =>
        Promise.all(
          sources.map(async (source) => {
            const { records } = await airtable.select(source.table, {
              formula: searchFormula(source.source, query),
              fields: [source.id, source.title, ...source.sub],
              sort: source.sort,
              pageSize: 8,
              maxRecords: 8
            });

            return records.map((record) => ({
              section: source.section,
              id: record.id,
              label: text(flat(record.fields?.[source.id])),
              title: text(flat(record.fields?.[source.title])),
              sub: source.sub.map((field) => text(flat(record.fields?.[field]))).filter(Boolean).join(" · ")
            }));
          })
        )
      );

      res.json({ results: groups.flat() });
    } catch (err) {
      console.error("[admin] search failed:", err.message);
      res.status(502).json({ error: "Search failed. Try again." });
    }
  });

  /* ----- buttons ----- */

  function listFieldsFor(source, actionKeys) {
    const fields = new Set(actionFields(source, actionKeys));
    if (actionKeys.some((key) => key === "track" || key === "discord")) for (const field of LINK_FIELDS[source] || []) fields.add(field);
    return [...fields];
  }

  function listFields(view) {
    return [...new Set([...fieldsFor(view), ...(view.actions.length ? listFieldsFor(view.source, view.actions) : [])])];
  }

  const service = (base) => text(base).replace(/\/$/, "");

  async function post(url, body, headers = {}) {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      // The owning service's own sentence is the useful one ("This offer is no longer available.").
      // Its details too when they say more: "Failed to carry out the decision"
      // alone hid why ORD-031106's consignor was never told (11-11-2026).
      const said = text(data.error || data.message || data.details);
      const why = text(data.details) && text(data.details) !== said ? `${said}: ${text(data.details)}` : said;
      throw new ActionError(why || `The service answered ${response.status}.`, response.status >= 500 ? 502 : 409);
    }

    return data;
  }

  // Delivery dates for Seller Payouts (admin/payoutDue.js).
  const deliveriesDb = createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl });
  const deliveriesFor = deliveriesDb.configured ? createDeliveryLookup({ db: deliveriesDb }) : null;
  const arrivalsFor = deliveriesDb.configured ? createArrivalLookup({ db: deliveriesDb }) : null;
  const payoutTerms = deliveriesDb.configured ? createPayoutTerms({ db: deliveriesDb, fallback: payoutWorkingDays() }) : null;

  const deps = {
    airtable,
    returns,

    // Manual Deal books the purchase the way External Sales does
    // (admin/manualDeal.js, admin/purchaseExpense.js).
    purchases: returnsRompslomp.configured
      ? createPurchaseExpense({
        rompslomp: returnsRompslomp,
        forCompany: (companyId) => createRompslomp({ token: services.rompslompToken, companyId, fetchImpl })
      })
      : null,
    sendMail: services.sendInvoiceMail || null,
    mailFrom: services.invoiceMailFrom || "",
    postJson: (url, body) => post(url, body),

    // The lists behind the store's and buyer's own Offers tabs.
    async getKc(pathName, params) {
      if (!service(services.kickzBaseUrl) || !text(services.counterOffersSecret)) {
        throw new ActionError("This button needs COUNTER_OFFERS_SECRET on this service.", 503);
      }

      const url = new URL(`${service(services.kickzBaseUrl)}${pathName}`);
      for (const [name, value] of Object.entries(params || {})) url.searchParams.set(name, value);

      const response = await fetchImpl(url, {
        headers: { Accept: "application/json", "x-kc-secret": services.counterOffersSecret },
        signal: AbortSignal.timeout(60_000)
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new ActionError(text(data.error || data.details) || `Kickz Caviar answered ${response.status}.`, 502);
      }

      return data;
    },

    callKc(pathName, body, which = "counter") {
      const secret = which === "portal" ? services.kcPortalSecret : services.counterOffersSecret;
      if (!service(services.kickzBaseUrl) || !text(secret)) {
        throw new ActionError(which === "portal" ? "Sending member offers needs KC_PORTAL_SECRET on this service." : "This button needs COUNTER_OFFERS_SECRET on this service.", 503);
      }
      return post(`${service(services.kickzBaseUrl)}${pathName}`, body, { "x-kc-secret": secret });
    },

    callWms(pathName, body) {
      if (!service(services.wmsBaseUrl)) throw new ActionError("The WMS address is not configured.", 503);
      return post(`${service(services.wmsBaseUrl)}${pathName}`, body);
    },

    get itemShippedUrl() {
      return service(services.discordUpdatesBaseUrl) ? `${service(services.discordUpdatesBaseUrl)}/` : "";
    },

    get discordUpdatesUrl() {
      return service(services.discordUpdatesBaseUrl) ? `${service(services.discordUpdatesBaseUrl)}/` : "";
    },

    get deliveredWebhookUrl() {
      return text(services.deliveredWebhookUrl);
    },

    // Mark Delivered by hand: today becomes the delivery day for the payout,
    // unless AfterShip's date is already there. Never fails the action.
    async recordDelivery(args) {
      if (!deliveriesDb.configured) return "";
      try {
        await recordManualDelivery(deliveriesDb, args);
        return "";
      } catch (err) {
        console.error("[admin] delivery date not recorded:", err.message);
        return "The delivery date for the seller payout could not be saved.";
      }
    },

    // A notification that fails must not undo the status that was already
    // written; it comes back as a sentence in the result instead.
    async notify(url, body, label) {
      if (!url) return `No ${label} sent (not configured here).`;

      try {
        await post(url, body);
        return "";
      } catch (err) {
        console.error("[admin] notification failed:", label, err.message);
        return `The ${label} could not be sent.`;
      }
    },

    async firstLinked(table, value, fields) {
      const id = Array.isArray(value) ? value[0] : value;
      if (!id) return null;
      return (await airtable.byIds(table, [id], fields).catch(() => new Map())).get(id) || null;
    }
  };

  async function freshRecord(source, id, key) {
    if (!TABLES[source] || source === "units" || source === "merchants") throw new ActionError("Unknown list", 404);
    if (!/^rec[A-Za-z0-9]{14}$/.test(id)) throw new ActionError("Invalid record", 400);

    const idField = PANELS[source]?.[0]?.fields?.[0]?.field;
    const fields = [...new Set([...actionFields(source, [key]), ...(idField ? [idField] : [])])];
    const found = await airtable.byIds(TABLES[source], [id], fields);

    if (!found.has(id)) throw new ActionError("This record no longer exists.", 404);

    return { id, fields: found.get(id), label: idField ? text(flat(found.get(id)[idField])) : id };
  }

  function actionError(res, err, key) {
    if (err instanceof ActionError) return res.status(err.status).json({ error: err.message });
    console.error("[admin] action failed:", key, err.message);
    return res.status(502).json({ error: "Something went wrong while doing this. Nothing is guaranteed to have changed; check the record." });
  }

  // What the dialog should say for this record right now.
  // The Asia partner's deal, asked for by the Kickz Caviar portal once the
  // partner and the store agreed (admin/asiaDeal.js).
  mountAsiaDeal(router, { deps, internalSecret: services.counterOffersSecret });

  router.get("/api/admin/action", async (req, res) => {
    const key = text(req.query.action);
    const source = text(req.query.source);

    try {
      if (!publicActions()[key]) throw new ActionError("This button does not exist.", 404);
      const record = await freshRecord(source, text(req.query.id), key);
      res.json({ label: record.label, ...(await describeAction(key, source, record, deps)) });
    } catch (err) {
      actionError(res, err, key);
    }
  });

  async function perform(req, res, { key, source, id, input, file }) {
    try {
      const record = await freshRecord(source, id, key);
      const result = await runAction({ key, source, record, input, file, deps, actor: req.admin });

      cache.clear();
      audit.record({
        actor: req.admin,
        action: publicActions()[key]?.label || key,
        source,
        recordId: id,
        label: record.label,
        details: { changed: result.changed || null, note: result.message }
      });

      res.json({ ok: true, message: result.message });
    } catch (err) {
      actionError(res, err, key);
    }
  }

  router.post("/api/admin/action", async (req, res) => {
    const input = req.body?.input && typeof req.body.input === "object" ? req.body.input : {};
    const key = text(req.body?.action);

    if (publicActions()[key]?.upload) return res.status(400).json({ error: "Upload the file through the upload form." });

    await perform(req, res, { key, source: text(req.body?.source), id: text(req.body?.id), input, file: null });
  });

  // The label itself travels as the raw PDF, so the JSON body limit of the
  // rest of the portal does not apply to it.
  router.post("/api/admin/action/upload", express.raw({ type: "application/pdf", limit: "10mb" }), async (req, res) => {
    const key = text(req.query.action);

    if (!publicActions()[key]?.upload) return res.status(400).json({ error: "This button does not take a file." });
    if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: "The label must be a PDF file." });

    await perform(req, res, {
      key,
      source: text(req.query.source),
      id: text(req.query.id),
      input: { tracking: text(req.query.tracking) },
      file: req.body
    });
  });

  /* ----- New Order: a store order made by hand (admin/adminNewOrder.js) ----- */

  const newOrderError = (res, err) => {
    const status = err instanceof NewOrderError || err?.status ? Number(err.status) || 400 : 502;
    if (status >= 500) console.error("[admin] new order failed:", err.message);
    res.status(status).json({ error: err.message || "That did not work." });
  };

  router.get("/api/admin/new-order/stores", async (req, res) => {
    try {
      res.json({ stores: await listMerchants(deps) });
    } catch (err) {
      newOrderError(res, err);
    }
  });

  router.post("/api/admin/new-order/lookup", async (req, res) => {
    try {
      res.json(await lookupProduct({ sku: req.body?.sku, deps }));
    } catch (err) {
      newOrderError(res, err);
    }
  });

  router.post("/api/admin/new-order", async (req, res) => {
    try {
      const result = await createNewOrder({ input: req.body || {}, deps });

      cache.clear();
      audit.record({
        actor: req.admin,
        action: "New Order",
        source: "store",
        recordId: result.id,
        label: result.order_id,
        details: { changed: result.changed, note: result.message }
      });

      res.json({ ok: true, message: result.message, id: result.id, order_id: result.order_id });
    } catch (err) {
      newOrderError(res, err);
    }
  });

  /* ----- Open Payments ----- */

  router.get("/api/admin/payments", async (req, res) => {
    const filters = {
      stores: [].concat(req.query.store || []).map(text),
      storeMode: req.query.store_mode === "exclude" ? "exclude" : "include",
      search: text(req.query.q),
      kind: ["store", "mwtb", "labels", "subscriptions"].includes(req.query.kind) ? req.query.kind : "all"
    };

    try {
      const data = await cached(JSON.stringify(["payments", filters, req.query._ ? Date.now() : 0]), () => loadOpenPayments(airtable, filters));

      // Unfiltered, this is the number behind the tab in the sidebar.
      if (!filters.stores.length && !filters.search && filters.kind === "all") lastMoneyCounts["money/payments"] = data.count;

      res.json(data);
    } catch (err) {
      console.error("[admin] open payments failed:", err.message);
      res.status(502).json({ error: "Could not load the open payments from Airtable." });
    }
  });

  const paymentDeps = {
    airtable,

    async tellKickzPaid(memberWtbIds) {
      if (!service(services.kickzBaseUrl) || !text(services.counterOffersSecret)) {
        return "Kickz Caviar was not told these want-to-buys are paid (not configured here); the seller's label step may wait.";
      }

      const failed = [];

      for (const id of memberWtbIds) {
        try {
          await post(`${service(services.kickzBaseUrl)}/api/internal/member-wtb-paid`, { member_wtb_record_id: id }, { "x-kc-secret": services.counterOffersSecret });
        } catch (err) {
          console.error("[admin] member-wtb-paid failed:", id, err.message);
          failed.push(id);
        }
      }

      return failed.length ? `Kickz Caviar could not be told about ${failed.length} paid want-to-buy(s); the seller's label step may wait.` : "";
    },

    // A payment link that stays live could still take money for amounts that are paid now.
    async archiveMollieLink(linkId) {
      if (!text(services.mollieApiKey)) return "the Mollie link could not be switched off here (no Mollie key); it can still be paid.";

      try {
        const response = await fetchImpl(`https://api.mollie.com/v2/payment-links/${encodeURIComponent(linkId)}`, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${services.mollieApiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ archived: true }),
          signal: AbortSignal.timeout(20_000)
        });

        if (response.ok) return "";

        const data = await response.json().catch(() => ({}));
        console.error("[admin] archiving Mollie link failed:", linkId, response.status, data.detail || data.title);
        return "the Mollie link could not be switched off; it can still be paid. Deactivate it in Mollie.";
      } catch (err) {
        console.error("[admin] archiving Mollie link failed:", linkId, err.message);
        return "the Mollie link could not be switched off; it can still be paid. Deactivate it in Mollie.";
      }
    }
  };

  router.post("/api/admin/payments/mark-paid", async (req, res) => {
    try {
      const result = await markPaidByBankTransfer({ targets: req.body?.targets, deps: paymentDeps });

      cache.clear();

      for (const target of result.targets) {
        audit.record({
          actor: req.admin,
          action: "Mark paid (bank transfer)",
          source: target.source,
          recordId: target.id,
          label: target.label,
          details: { store: result.store, total: result.total, count: result.count, cancelled_links: result.cancelled }
        });
      }

      const amount = result.total.toLocaleString("nl-NL", { style: "currency", currency: "EUR" });
      const message = [
        `${result.count} amount${result.count === 1 ? "" : "s"} for ${result.store} marked paid (${amount}, bank transfer).`,
        result.cancelled.length ? `Cancelled payment link ${result.cancelled.join(", ")}.` : "",
        ...result.notes
      ].filter(Boolean).join(" ");

      res.json({ ok: true, message });
    } catch (err) {
      if (err instanceof PaymentError) return res.status(err.status).json({ error: err.message });
      console.error("[admin] mark paid failed:", err.message);
      res.status(502).json({ error: "Something went wrong while marking this paid. Check the records before trying again." });
    }
  });

  /*
   * Store orders whose invoice Rompslomp has as paid: the bank transfers
   * Dario linked there. Every half hour, and on the button in Open Payments.
   */
  const paymentsRompslomp = createRompslomp({ token: services.rompslompToken, companyId: services.rompslompCompanyId || undefined, fetchImpl });
  let rompslompFollowing = null;

  function followRompslomp(actor) {
    if (rompslompFollowing) return rompslompFollowing;

    rompslompFollowing = followRompslompPayments({
      deps: {
        airtable,
        rompslomp: paymentsRompslomp,
        markPaid: (targets, paidAt) => markPaidByBankTransfer({ targets, deps: paymentDeps, paidAt })
      }
    }).then((result) => {
      if (result.marked.length) cache.clear();
      for (const item of result.marked) {
        audit.record({
          actor,
          action: "Mark paid (Rompslomp)",
          source: item.source || "store",
          recordId: item.id,
          label: item.label,
          details: { store: item.store, invoice: item.invoice, paid_on: item.date, date_from: item.how, batch_record_id: item.batch_record_id }
        });
      }
      return result;
    }).finally(() => {
      rompslompFollowing = null;
    });

    return rompslompFollowing;
  }

  router.post("/api/admin/payments/check-rompslomp", async (req, res) => {
    if (!paymentsRompslomp.configured) return res.status(503).json({ error: "This service has no ROMPSLOMP_API_TOKEN." });

    try {
      const result = await followRompslomp(req.admin);
      const lines = [];

      if (!result.marked.length) lines.push(`Rompslomp has none of the ${result.checked} open invoiced store orders, label and subscription invoices as paid.`);

      const byStore = new Map();
      for (const item of result.marked) {
        const key = `${item.store} on ${item.date.split("-").reverse().join("-")}`;
        byStore.set(key, [...(byStore.get(key) || []), item.label]);
      }
      for (const [key, labels] of byStore) lines.push(`Paid: ${labels.join(", ")} (${key}).`);

      const guessed = result.marked.filter((item) => item.how.startsWith("date not found"));
      if (guessed.length) lines.push(`No bank line found for ${guessed.map((item) => item.invoice).join(", ")}, so today is the paid date.`);
      for (const item of result.skipped) lines.push(`Left open: ${item.label} (${item.invoice}): ${item.reason}.`);
      for (const item of result.errors) lines.push(`Not marked: ${item.labels.join(", ")}: ${item.message}`);
      lines.push(...new Set(result.marked.flatMap((item) => item.notes)));

      res.json({ ok: true, ...result, message: lines.join(" ") });
    } catch (err) {
      console.error("[admin] rompslomp payments failed:", err.message);
      res.status(502).json({ error: `Could not check Rompslomp: ${err.message}` });
    }
  });

  if (enabled && paymentsRompslomp.configured && externalSalesSyncMs > 0) {
    const tick = () => followRompslomp({ name: "Rompslomp sync", email: "" })
      .then((out) => { if (out.marked.length || out.skipped.length || out.errors.length) console.log("[open payments rompslomp]", JSON.stringify(out)); })
      .catch((err) => console.error("[open payments rompslomp]", err.message));
    setTimeout(tick, 120_000).unref?.();
    setInterval(tick, 30 * 60_000).unref?.();
  }

  /* ----- Payouts ----- */

  router.get("/api/admin/payouts", async (req, res) => {
    const filters = {
      shipping: SHIPPING_FILTERS.includes(req.query.shipping) ? req.query.shipping : "all",
      type: text(req.query.type),
      search: text(req.query.q)
    };

    try {
      const data = await cached(JSON.stringify(["payouts", filters, req.query._ ? Date.now() : 0]), async () => {
        // Supabase unreachable: one number for everything (PAYOUT_WORKING_DAYS).
        const terms = payoutTerms ? await payoutTerms.list().catch((err) => {
          console.error("[payouts] payout terms not read:", err.message);
          return null;
        }) : null;
        return loadPayouts(airtable, filters, { openReturns: returns.openByUnit, deliveriesFor, arrivalsFor, workingDays: payoutWorkingDays(), terms });
      });

      if (filters.shipping === "all" && !filters.type && !filters.search) lastMoneyCounts["money/payouts"] = data.count;

      res.json(data);
    } catch (err) {
      console.error("[admin] payouts failed:", err.message);
      res.status(502).json({ error: "Could not load the payouts from Airtable." });
    }
  });

  // Payments Log: what was paid per day, per seller (admin/paymentsLog.js).
  const paymentsLog = createPaymentsLog({ airtable, db: createSupabaseRest({ supabaseUrl, serviceKey, fetchImpl }) });
  router.get("/api/admin/payouts/log", async (req, res) => {
    try {
      res.json(await paymentsLog.load({ days: req.query.days }));
    } catch (err) {
      console.error("[admin] payments log failed:", err.message);
      res.status(502).json({ error: "The Payments Log could not be read." });
    }
  });

  // The payout term: working days after delivery, from a delivery day on.
  router.post("/api/admin/payouts/terms", async (req, res) => {
    if (!payoutTerms) return res.status(503).json({ error: "Payout terms need SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on this service." });
    try {
      const body = req.body || {};
      const terms = body.remove
        ? await payoutTerms.remove(body.remove)
        : await payoutTerms.set({ effectiveFrom: body.effective_from, workingDays: body.working_days, note: body.note, actor: req.admin?.name || req.admin?.email || "" });

      cache.clear();
      audit.record({
        actor: req.admin,
        action: body.remove ? "Payout term removed" : "Payout term set",
        source: "payout_terms",
        recordId: String(body.remove || body.effective_from || ""),
        label: body.remove ? `term ${body.remove}` : `${body.working_days} working days from ${body.effective_from}`,
        details: { terms }
      });
      res.json({ ok: true, terms });
    } catch (err) {
      if (err instanceof PayoutTermError) return res.status(err.status).json({ error: err.message });
      console.error("[admin] payout term failed:", err.message);
      res.status(502).json({ error: "The payout term could not be saved." });
    }
  });

  router.post("/api/admin/payouts/mark-paid", async (req, res) => {
    try {
      const result = await markUnitsPaid({ ids: req.body?.ids, note: req.body?.note, payAnyway: req.body?.pay_anyway === true, airtable, openReturns: returns.openByUnit });

      cache.clear();

      for (const unit of result.units) {
        audit.record({
          actor: req.admin,
          action: "Payout marked paid",
          source: "units",
          recordId: unit.id,
          label: unit.item,
          details: { seller: result.seller, units: result.count, total: result.total, note: text(req.body?.note) || null }
        });
      }

      const amount = result.total.toLocaleString("nl-NL", { style: "currency", currency: "EUR" });
      res.json({ ok: true, message: `${result.count} unit${result.count === 1 ? "" : "s"}${result.seller ? ` of ${result.seller}` : ""} marked Paid (${amount}).` });
    } catch (err) {
      if (err instanceof PayoutError) return res.status(err.status).json({ error: err.message });
      console.error("[admin] payout mark paid failed:", err.message);
      res.status(502).json({ error: "Something went wrong while marking these paid. Check the units before trying again." });
    }
  });

  // Payment Export (admin/sepaExport.js): the IBAN found per unit first, for the dialog.
  let mollieBusiness = null;
  router.post("/api/admin/payouts/sepa-preview", async (req, res) => {
    try {
      const rows = await loadPayoutRows(airtable, req.body?.ids, { openReturns: returns.openByUnit });
      // Mollie's account and balance, so the dialog shows the token works before paying.
      let mollie = false;
      let mollieAccount = null;
      let mollieError = "";
      if (mollieBusinessConfigured()) {
        try {
          mollieBusiness ||= createMollieBusiness();
          mollieAccount = await mollieBusiness.accountStatus();
          mollie = mollieAccount.ibanMatches && mollieAccount.status === "active";
          if (!mollieAccount.ibanMatches) mollieError = `MOLLIE_BUSINESS_IBAN does not match the account Mollie gives (${mollieAccount.iban}).`;
          else if (mollieAccount.status !== "active") mollieError = `The Mollie account is ${mollieAccount.status}.`;
        } catch (err) {
          mollieError = err.message;
          console.error("[admin] mollie account check failed:", err.message);
        }
      }
      res.json({
        ok: true,
        today: amsterdamDay(new Date()),
        mollie,
        mollie_account: mollieAccount,
        mollie_error: mollieError,
        rows: rows.map((row) => ({
          id: row.id, item: row.item, amount: row.amount, status: row.status, reference_id: row.reference_id,
          seller_key: row.seller_record_id, seller: row.seller, iban: row.iban, return: row.return || null,
          // iban / paypal / missing: which part of the dialog the seller is in.
          channel: payoutChannel(row.seller.payout_info)
        }))
      });
    } catch (err) {
      if (err instanceof PayoutError) return res.status(err.status).json({ error: err.message });
      console.error("[admin] payout export preview failed:", err.message);
      res.status(502).json({ error: "The selected units could not be read." });
    }
  });

  // An IBAN filled in in Payment Export, kept on the seller's Payout Info.
  router.post("/api/admin/payouts/seller-iban", async (req, res) => {
    try {
      const saved = await saveSellerIban({ airtable, sellerRecordId: req.body?.seller_record_id, iban: req.body?.iban });
      cache.clear();
      audit.record({ actor: req.admin, action: "Seller IBAN added", source: "sellers", recordId: text(req.body?.seller_record_id), label: saved.iban, details: { from: "Payment Export" } });
      res.json({ ok: true, iban: saved.iban, payout_info: saved.payout_info });
    } catch (err) {
      if (err instanceof PayoutError) return res.status(err.status).json({ error: err.message });
      console.error("[admin] seller iban failed:", err.message);
      res.status(502).json({ error: "The IBAN could not be saved on the seller." });
    }
  });

  router.post("/api/admin/payouts/sepa-export", async (req, res) => {
    try {
      const markPaid = req.body?.mark_paid === true;
      const result = await exportPayouts({
        payments: req.body?.payments,
        executionDate: text(req.body?.execution_date),
        markPaid,
        payAnyway: req.body?.pay_anyway === true,
        airtable,
        openReturns: returns.openByUnit,
        today: amsterdamDay(new Date())
      });

      if (markPaid) cache.clear();
      for (const unit of result.units) {
        audit.record({
          actor: req.admin,
          action: markPaid ? "Payout exported and marked paid" : "Payout exported",
          source: "units",
          recordId: unit.id,
          label: unit.item,
          details: { seller: unit.seller, file: result.filename, transfers: result.count, total: result.total }
        });
      }

      const amount = result.total.toLocaleString("nl-NL", { style: "currency", currency: "EUR" });
      res.json({
        ok: true,
        xml: result.xml,
        filename: result.filename,
        message: `${result.count} transfer${result.count === 1 ? "" : "s"} (${amount}) in ${result.filename}${markPaid ? `; ${result.marked} unit${result.marked === 1 ? "" : "s"} marked Paid, Payment Note ${result.batch}` : "; not marked Paid, so Rompslomp cannot find the batch's units yet"}.`
      });
    } catch (err) {
      if (err instanceof PayoutError) return res.status(err.status).json({ error: err.message });
      console.error("[admin] payout export failed:", err.message);
      res.status(502).json({ error: "The export failed. Check the units before trying again: some may already be marked Paid." });
    }
  });

  // The same payments from the Mollie Business Account (admin/mollieBusiness.js):
  // draft transfers, approved in the Mollie app, then paid instantly.
  router.post("/api/admin/payouts/mollie-pay", async (req, res) => {
    try {
      if (!mollieBusinessConfigured()) return res.status(503).json({ error: "Mollie is not set up on the server yet (MOLLIE_BUSINESS_TOKEN)." });
      mollieBusiness ||= createMollieBusiness();
      const markPaid = req.body?.mark_paid !== false;
      const result = await payPayoutsViaMollie({
        payments: req.body?.payments,
        markPaid,
        payAnyway: req.body?.pay_anyway === true,
        airtable,
        openReturns: returns.openByUnit,
        mollie: mollieBusiness
      });

      if (result.marked) cache.clear();
      for (const unit of result.units) {
        audit.record({
          actor: req.admin,
          action: markPaid ? "Payout sent to Mollie and marked paid" : "Payout sent to Mollie",
          source: "units",
          recordId: unit.id,
          label: unit.item,
          details: { seller: unit.seller, draft: unit.draft, total: result.total }
        });
      }

      const amount = result.total.toLocaleString("nl-NL", { style: "currency", currency: "EUR" });
      const failed = result.failed.map((f) => `${f.name} (${f.items.join(", ")}): ${f.error}`).join("; ");
      res.status(result.count ? 200 : 502).json({
        ok: result.count > 0,
        transfers: result.transfers,
        failed: result.failed,
        error: result.count ? undefined : `Nothing was sent to Mollie. ${failed}`,
        message: `${result.count} transfer${result.count === 1 ? "" : "s"} (${amount}) waiting for approval in the Mollie app` +
          (markPaid ? `; ${result.marked} unit${result.marked === 1 ? "" : "s"} marked Paid` : "") +
          (failed ? `. Not sent, still on To Pay: ${failed}` : "") + "."
      });
    } catch (err) {
      if (err instanceof PayoutError || err instanceof MollieBusinessError) return res.status(err.status).json({ error: err.message });
      console.error("[admin] mollie payout failed:", err.message);
      res.status(502).json({ error: "Sending to Mollie failed. Check the units and the Mollie app before trying again." });
    }
  });

  // One record for the side panel, with its unit and its history.
  router.get("/api/admin/record", async (req, res) => {
    const source = text(req.query.source);
    const id = text(req.query.id);

    if (!PANELS[source]) return res.status(404).json({ error: "Unknown list" });
    if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return res.status(400).json({ error: "Invalid record" });

    try {
      const view = findView(text(req.query.section), text(req.query.view));
      const tabActions = view && view.source === source ? view.actions : [];
      const found = await airtable.byIds(TABLES[source], [id], [...new Set([...panelFields(source), ...listFieldsFor(source, tabActions)])]);
      const fields = found.get(id);

      if (!fields) return res.status(404).json({ error: "This record no longer exists." });

      const unitId = (fields["Linked Inventory Unit"] || [])[0];
      const units = unitId ? await airtable.byIds(TABLES.units, [unitId], UNIT_FIELDS).catch(() => new Map()) : new Map();
      const unit = units.get(unitId);

      const draw = (group, from) => ({
        title: group.title,
        fields: group.fields.map((spec) => ({ label: spec.label, type: spec.type, ...cellValue(spec, from, unit) }))
      });

      const groups = PANELS[source].map((group) => draw(group, fields));
      if (unit) groups.push(draw(UNIT_PANEL, unit));

      const idField = PANELS[source][0].fields[0].field;

      res.json({
        id,
        source,
        label: text(flat(fields[idField])),
        groups,
        actions: availableActions(source, tabActions, fields),
        links: rowLinks(source, fields),
        timeline: await audit.forRecord(id)
      });
    } catch (err) {
      console.error("[admin] record failed:", source, id, err.message);
      res.status(502).json({ error: "Could not load this record from Airtable." });
    }
  });

  return { router, enabled, externalSales: externalSalesStore };
}

export function adminPagePath(dirname) {
  return path.join(dirname, "private", "admin.html");
}

// Exposed for the tests.
export const _internal = { flat, number, formulaString, VIEWS };
