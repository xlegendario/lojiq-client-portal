import dotenv from "dotenv";
import express from "express";
import crypto from "crypto";
import sgMail from "@sendgrid/mail";
import path from "path";
import { fileURLToPath } from "url";
import Airtable from "airtable";
import compression from "compression";
import cron from "node-cron";
import { apiAccessPagePath, createApiAccess } from "./apiAccess.js";
import { adminPagePath, createAdminPortal } from "./admin/adminRouter.js";
import { createPartnerPortal, partnerPagePath } from "./partner/partnerPortal.js";
import { confirmsTo, createWebsiteLead } from "./websiteLead.js";
import { createAuditLog } from "./admin/adminAudit.js";
import { createSavedFilters } from "./admin/adminFilters.js";
import { suggestedItems } from "./shelfSuggested.js";
import { cachedRead, categoryOf, createStockCache, normSku, query, sizePrices, summarise, trendingSkus } from "./catalogueAdd.js";
import { allSizes, pageBands } from "./catalogueSizes.js";
import { sortMine } from "./catalogueMine.js";
import { normalizeSize } from "./vendor/sizes.js";
import { modelFor } from "./vendor/models.js";
import { STORE_MARGINS, readStoreMargins, sellingPriceFor } from "./vendor/storePricing.js";
import { startBands } from "./vendor/storeMargins.js";
import { firmRangeFields, followsPricing } from "./marginSync.js";

dotenv.config();

const app = express();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.get("/portal", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "portal.html"));
});

app.get("/portal/listings", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "listings.html"));
});

app.get("/shop", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "shop.html"));
});


// The guide gates itself on the merchant in localStorage, the same way
// portal.html does, and hides the sections that do not apply to their
// Order Intake.
app.get("/guide", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "guide.html"));
});

app.get("/payment-summary", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "payment-summary.html"));
});

app.get("/reset-password", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "reset-password.html"));
});

// Internal: onboarding a new store. The page lives here so it sits on the
// portal domain, but the work happens in the Discord updates service - that is
// where the bot token is, and it should stay in one place.
app.get("/store-signup", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "store-signup.html"));
});

// The page prices its live preview with the same code as the push (vendor/storePricing.js imports nothing).
app.get("/vendor/storePricing.js", (_req, res) => {
  res.type("text/javascript").sendFile(path.join(__dirname, "vendor", "storePricing.js"));
});

app.use(express.static(path.join(__dirname, "public")));
/*
 * One parser for the whole service, at Express's own 100kb, and that is
 * right for every route here but one: a pasted screenshot is megabytes, and
 * this would refuse it with a bare 413 long before the route that knows what
 * to do with it ever runs. That path brings its own parser, so it is left
 * alone here.
 */
const OWN_PARSER = ["/api/admin/wtb-match/photo", "/api/partner/forwards", "/api/partner/labels/read", "/api/partner/documents"];

app.use((req, res, next) => (
  OWN_PARSER.includes(req.path) ? next() : express.json()(req, res, next)
));
app.use(express.urlencoded({ extended: false }));
app.use(compression());

const {
  PORT = 3000,
  AIRTABLE_TOKEN,
  AIRTABLE_BASE_ID,
  AIRTABLE_MERCHANTS_TABLE = "Merchants",
  AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE = "Unfulfilled Orders Log",
  AIRTABLE_RETURNS_TABLE = "Incoming Returns",
  AIRTABLE_INVENTORY_TABLE = "Inventory Units",
  AIRTABLE_SELLERS_TABLE = "Sellers Database",
  AIRTABLE_LABEL_REQUEST_ROUTING_TABLE = "Label Request Routing",
  RETURN_SERVICE_BASE_URL = "https://lojiq-wms.onrender.com",
  SENDGRID_API_KEY,
  APP_PUBLIC_BASE_URL = "https://lojiq-client-portal.onrender.com",
  RESET_EMAIL_FROM,

  // Where the "Book a call" form on lojiq.io arrives.
  WEBSITE_LEAD_TO = "info@lojiq.io",
  KICKZ_PORTAL_BASE_URL = "https://kickzcaviar.com",
  DISCORD_UPDATES_BASE_URL = "https://airtable-discord-updates.onrender.com",
  COUNTER_OFFERS_SECRET,
  MOLLIE_API_KEY,
  MOLLIE_REPORTING_TOKEN,
  MOLLIE_PROFILE_ID,
  ADMIN_SYNC_SECRET,
  MOLLIE_MODE = "test",
  MOLLIE_REDIRECT_URL = "https://portal.lojiq.io/portal",
  MOLLIE_WEBHOOK_URL = "https://portal.lojiq.io/api/mollie/webhook",

  AIRTABLE_PAYMENT_BATCHES_TABLE = "Payment Batches",
  AIRTABLE_MEMBER_WTBS_TABLE = "Member WTBs",

  // API Access. Without a session secret the page and its routes stay off.
  LOJIQ_SESSION_SECRET,
  LOJIQ_PUBLIC_ORIGIN = "https://portal.lojiq.io",

  // Admin portal. Stays off until both the secret and the accounts are set.
  LOJIQ_ADMIN_SECRET,
  LOJIQ_ADMIN_USERS,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,

  // Admin buttons that go beyond this service. Without them those buttons say
  // what is missing instead of failing silently.
  KC_PORTAL_SECRET,
  DELIVERED_DISCORD_WEBHOOK_URL,

  // Invoice downloads: the PDF is fetched from Rompslomp when a store asks.
  ROMPSLOMP_API_TOKEN,
  ROMPSLOMP_COMPANY_ID = "1296508534",

  // External Sales invoices go out as Kickz Caviar, from the verified
  // noreply sender in the same SendGrid account; replies go to info@.
  EXTERNAL_INVOICE_FROM = "noreply@kickzcaviar.nl",
  EXTERNAL_INVOICE_REPLY_TO = "info@kickzcaviar.nl"
} = process.env;

// One invoice mail through SendGrid's API, with the PDFs attached.
async function sendInvoiceMail({ to, from, replyTo, subject, text, html, attachments }) {
  const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${SENDGRID_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from,
      ...(replyTo ? { reply_to: { email: replyTo } } : {}),
      subject,
      content: [
        ...(text ? [{ type: "text/plain", value: text }] : []),
        ...(html ? [{ type: "text/html", value: html }] : [])
      ],
      ...(attachments?.length ? { attachments } : {})
    }),
    signal: AbortSignal.timeout(30_000)
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`SendGrid said no (${response.status}): ${body.slice(0, 300)}`);
  }
}

if (!AIRTABLE_TOKEN) throw new Error("Missing AIRTABLE_TOKEN");
if (!AIRTABLE_BASE_ID) throw new Error("Missing AIRTABLE_BASE_ID");
if (!SENDGRID_API_KEY) throw new Error("Missing SENDGRID_API_KEY");
if (!RESET_EMAIL_FROM) throw new Error("Missing RESET_EMAIL_FROM");

sgMail.setApiKey(SENDGRID_API_KEY);

const airtable = new Airtable({ apiKey: AIRTABLE_TOKEN }).base(AIRTABLE_BASE_ID);

/*
 * API Access: the page, the store's keys and webhooks, and the API itself
 * passed through to where it runs. See apiAccess.js for why this one corner
 * of the portal has a real session.
 */
const apiAccess = createApiAccess({
  sessionSecret: LOJIQ_SESSION_SECRET,
  kickzBaseUrl: KICKZ_PORTAL_BASE_URL,
  serviceSecret: COUNTER_OFFERS_SECRET,
  publicOrigin: LOJIQ_PUBLIC_ORIGIN,
  loadMerchant: (merchantId) => getCachedMerchant(merchantId),
  loadSeller: (merchant) => getMerchantBuyer(merchant),
  pageFile: apiAccessPagePath(__dirname)
});

app.use(apiAccess.router);
app.use(apiAccess.errorHandler);

// The "Book a call" form on lojiq.io. See websiteLead.js.
app.use(createWebsiteLead({ sendMail: sendInvoiceMail, from: RESET_EMAIL_FROM, to: WEBSITE_LEAD_TO, confirms: confirmsTo(process.env.WEBSITE_CONFIRM_TO) }));

/*
 * Partner dashboard: /partner and /api/partner, for suppliers whose pairs are
 * on our shelf. Accounts in Supabase partner_users; see partner/partnerPortal.js.
 */
const partnerPortal = createPartnerPortal({
  adminSecret: LOJIQ_ADMIN_SECRET,
  supabaseUrl: SUPABASE_URL,
  serviceKey: SUPABASE_SERVICE_ROLE_KEY,
  pageFile: partnerPagePath(__dirname),
  services: {
    airtable,
    sellersTable: AIRTABLE_SELLERS_TABLE,
    kickzBaseUrl: KICKZ_PORTAL_BASE_URL,
    internalSecret: COUNTER_OFFERS_SECRET,
    wmsBaseUrl: RETURN_SERVICE_BASE_URL,
    // The invoice on a forward: the same Rompslomp and mail as External Sales.
    rompslompToken: ROMPSLOMP_API_TOKEN,
    rompslompCompanyId: ROMPSLOMP_COMPANY_ID,
    sendMail: sendInvoiceMail,
    mailFrom: EXTERNAL_INVOICE_FROM,
    replyTo: EXTERNAL_INVOICE_REPLY_TO,
    // Reads tracking numbers off the labels a partner adds.
    anthropicApiKey: process.env.ANTHROPIC_API_KEY
  }
});

app.use(partnerPortal.router);

/*
 * Lojiq Admin: /admin and /api/admin, for Dario and his partner. Its own
 * accounts and its own signed cookie; nothing in it trusts a merchant id from
 * the browser. See admin/adminRouter.js.
 */
const adminPortal = createAdminPortal({
  usersJson: LOJIQ_ADMIN_USERS,
  sessionSecret: LOJIQ_ADMIN_SECRET,
  airtableToken: AIRTABLE_TOKEN,
  airtableBaseId: AIRTABLE_BASE_ID,
  audit: createAuditLog({ supabaseUrl: SUPABASE_URL, serviceKey: SUPABASE_SERVICE_ROLE_KEY }),
  savedFilters: createSavedFilters({ supabaseUrl: SUPABASE_URL, serviceKey: SUPABASE_SERVICE_ROLE_KEY }),
  services: {
    wmsBaseUrl: RETURN_SERVICE_BASE_URL,
    kickzBaseUrl: KICKZ_PORTAL_BASE_URL,
    counterOffersSecret: COUNTER_OFFERS_SECRET,
    kcPortalSecret: KC_PORTAL_SECRET,
    discordUpdatesBaseUrl: DISCORD_UPDATES_BASE_URL,
    deliveredWebhookUrl: DELIVERED_DISCORD_WEBHOOK_URL,
    mollieApiKey: MOLLIE_API_KEY,
    // Read-only token: the payouts tab reads settlements and their payments.
    mollieReportingToken: MOLLIE_REPORTING_TOKEN,
    mollieProfileId: MOLLIE_PROFILE_ID,
    rompslompToken: ROMPSLOMP_API_TOKEN,
    rompslompCompanyId: ROMPSLOMP_COMPANY_ID,
    sendInvoiceMail,
    invoiceMailFrom: EXTERNAL_INVOICE_FROM,
    mollieWebhookUrl: MOLLIE_WEBHOOK_URL,
    // Where a buyer lands after paying an External Sale's link.
    externalPaymentRedirectUrl: process.env.EXTERNAL_PAYMENT_REDIRECT_URL || "https://kickzcaviar.com",
    invoiceReplyTo: EXTERNAL_INVOICE_REPLY_TO,
    // Woovin payouts check every row against Woovin itself (read-only).
    woovinToken: process.env.WOOVIN_API_TOKEN || "",
    // Nordic Sneakers payouts and their invoices come from its Seller API (read-only).
    nordicKey: process.env.NORDIC_API_KEY || "",
    // Label invoices check every label with Sendcloud (read-only).
    sendcloudPublicKey: process.env.SENDCLOUD_PUBLIC_KEY || "",
    sendcloudSecretKey: process.env.SENDCLOUD_SECRET_KEY || "",
    // Last day of a filed VAT period; a later sale before it is invoiced today.
    booksClosedUntil: process.env.BOOKS_CLOSED_UNTIL || ""
  },
  pageFile: adminPagePath(__dirname),
  supabaseUrl: SUPABASE_URL,
  serviceKey: SUPABASE_SERVICE_ROLE_KEY,
  // The invoices partners make on their forwards, handled in Forward Service.
  forwardInvoices: { invoicing: partnerPortal.invoicing, buyers: partnerPortal.buyers, labels: partnerPortal.labels, documents: partnerPortal.documents }
});

app.use(adminPortal.router);


function asText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function escapeFormulaValue(value) {
  return asText(value).replace(/'/g, "\\'");
}

// NEW - the search box has to search in Airtable, not in the page that
// came back from it. Filtering afterwards only ever looked at the 20
// newest rows, so ALC Select Store searching 11221 - an Allocated order
// from a week earlier - got an empty table while the order was there.
// Backslashes go: escapeFormulaValue only handles quotes.
function airtableSearchFormula(search, fieldNames) {
  const term = asText(search).trim().toLowerCase().replace(/\\/g, "");

  if (!term) return "";

  const safeTerm = escapeFormulaValue(term);

  return `OR(${fieldNames
    .map((name) => `FIND('${safeTerm}', LOWER({${name}} & ''))`)
    .join(",")})`;
}

const STORE_ORDER_SEARCH_FIELDS = [
  "Shopify Order Number",
  "Shopify Product Name",
  "SKU",
  "Size",
  "Brand",
  "Tracking Number"
];

const MEMBER_WTB_SEARCH_FIELDS = [
  "Member WTB ID",
  "Product Name",
  "SKU",
  "Size",
  "Brand"
];

function getFirstAttachmentUrl(value) {
  if (!Array.isArray(value) || !value[0]?.url) return "";
  return value[0].url;
}

// Stores whose portal does not show the Returns tab, keyed on the Merchants
// record id. /api/returns answers empty for them as well.
const HIDE_RETURNS_MERCHANTS = new Set([
  "rec06TCmWGe4A9cPk" // Snrkickz
]);

function normalizeMerchant(record) {
  return {
    id: record.id,
    store_name: asText(record.fields["Store Name"]),
    portal_email: asText(record.fields["Portal Email"]),
    portal_password: asText(record.fields["Portal Password"]),
    portal_enabled: record.fields["Portal Enabled"] === true,
    seller_ids: Array.isArray(record.fields["Seller ID"])
      ? record.fields["Seller ID"]
      : [],
    stockx_account_mode: asText(record.fields["StockX Account Mode"]),
    goat_account_mode: asText(record.fields["GOAT Account Mode"]),
    hide_returns: HIDE_RETURNS_MERCHANTS.has(record.id),

    // Your shop only means something to a store whose Shopify we read; the
    // sidebar hides it for the rest (Shade Studios, Woovin, manual stores).
    has_shopify: Boolean(asText(record.fields["Shopify Store URL"])),

    // NEW - where this store's demand comes from. Blank means API,
    // which is every merchant that exists today, so nothing changes
    // for them until the field is set.
    // NEW - "both" joins "api" and "manual": a store on the integration can
    // still have orders that never touch it, and posting those by hand is
    // the whole point of the manual side. Blank stays "api", which is every
    // merchant that existed before this field.
    order_intake: (() => {
      const raw = asText(record.fields["Order Intake"]).trim().toLowerCase();

      if (raw === "manual") return "manual";
      if (raw === "both") return "both";

      return "api";
    })()
  };
}

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Ends the API Access session. The rest of logging out stays in the browser.
app.post("/api/logout", (req, res) => {
  apiAccess.clearSession(req, res);
  res.json({ ok: true });
});

/*
 * A store's invoice for one order, as a PDF, straight from Rompslomp.
 *
 * Not stored anywhere else: Rompslomp is the bookkeeping, so the PDF a store
 * downloads is always the one that is booked - also after a correction.
 *
 * Trusts only the signed session (see apiAccess.js), never the merchant id
 * the browser keeps: an invoice shows prices and VAT numbers. The order must
 * belong to that store. A store logged in from before the session existed is
 * asked to log in once more.
 */
app.get("/api/invoices/:recordId", async (req, res) => {
  try {
    const merchant = await apiAccess.merchantFor(req);

    if (!merchant) {
      return res.redirect("/?next=invoice");
    }

    const recordId = asText(req.params.recordId);

    if (!/^rec[a-zA-Z0-9]{14}$/.test(recordId)) {
      return res.status(400).send("Unknown order.");
    }

    // .find() resolves a record id across the whole base, so a Member WTB id
    // comes back from this call too, with its own fields. That is how the two
    // are told apart: a want-to-buy carries "Member WTB ID", and its owner is
    // the buyer's seller record - the same test the Member WTB payment uses.
    const order = await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).find(recordId).catch(() => null);
    const f = order?.fields || {};
    const isMemberWtb = Boolean(displayValue(f["Member WTB ID"]));

    const ownedByMerchant = isMemberWtb
      ? (merchant.seller_ids || []).some((sellerId) =>
          sellerId && [].concat(f["Buyer Seller Record ID"] || []).join(",").includes(sellerId))
      : asText(displayValue(f["Store Name"])) === asText(merchant.store_name);

    if (!order || !ownedByMerchant) {
      return res.status(404).send("No invoice found for this order.");
    }

    const invoiceId = asText(f["Rompslomp Invoice ID"]);

    if (!invoiceId) {
      return res.status(404).send("There is no invoice for this order yet.");
    }

    if (!ROMPSLOMP_API_TOKEN) {
      return res.status(503).send("Invoice downloads are not configured yet.");
    }

    const pdf = await fetch(
      `https://api.rompslomp.nl/api/v1/companies/${ROMPSLOMP_COMPANY_ID}/sales_invoices/${encodeURIComponent(invoiceId)}/pdf`,
      { headers: { Authorization: `Bearer ${ROMPSLOMP_API_TOKEN}`, Accept: "application/pdf" }, signal: AbortSignal.timeout(30_000) }
    );

    if (!pdf.ok) {
      console.error(`Invoice PDF ${invoiceId} for ${recordId}: Rompslomp answered ${pdf.status}`);
      return res.status(502).send("The invoice could not be loaded. Try again in a minute.");
    }

    const name = `Invoice ${asText(f["Rompslomp Invoice Number"]) || asText(f["Order ID"]) || asText(f["Member WTB ID"])}.pdf`.replace(/[^\w .-]/g, "");

    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `inline; filename="${name}"`);
    res.set("Cache-Control", "private, no-store");
    res.send(Buffer.from(await pdf.arrayBuffer()));
  } catch (err) {
    console.error("Invoice download failed:", err);
    res.status(500).send("The invoice could not be loaded.");
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const email = asText(req.body.email).toLowerCase();
    const password = asText(req.body.password);

    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }

    const records = await airtable(AIRTABLE_MERCHANTS_TABLE)
      .select({
        filterByFormula: `LOWER(TRIM({Portal Email} & '')) = '${escapeFormulaValue(email)}'`,
        maxRecords: 1
      })
      .firstPage();

    if (!records.length) {
      return res.status(401).json({ error: "Invalid login" });
    }

    const merchant = normalizeMerchant(records[0]);

    if (!merchant.portal_enabled) {
      return res.status(403).json({ error: "Portal access disabled" });
    }

    if (merchant.portal_password !== password) {
      return res.status(401).json({ error: "Invalid login" });
    }

    // Only API Access reads this. Everything else still works off the
    // merchant the page keeps in the browser, exactly as before.
    apiAccess.setSession(req, res, merchant.id);

    res.json({
      merchant: {
        id: merchant.id,
        store_name: merchant.store_name,
        portal_email: merchant.portal_email,
        stockx_account_mode: merchant.stockx_account_mode,

        // NEW - the sidebar hides what a manual store has no data for.
        order_intake: merchant.order_intake,
        hide_returns: merchant.hide_returns,
        has_shopify: merchant.has_shopify
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Login failed", details: err.message });
  }
});

/*
 * Onboarding a store: forwarded, not performed.
 *
 * Creating the role, the category and its channels needs the Lojiq bot token,
 * and that token lives in the Discord updates service. Copying it here to save
 * a hop would mean two services able to hand out roles in the server, which is
 * one more than anyone can keep track of.
 *
 * Forwarded server-side rather than posted from the browser, so the page stays
 * on this origin: no CORS to configure, and the password never travels to a
 * second domain from the client.
 */
app.post("/api/store-signup", async (req, res) => {
  try {
    const response = await fetch(`${DISCORD_UPDATES_BASE_URL}/api/store-signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body || {})
    });

    const data = await response.json().catch(() => ({
      error: "The Discord service returned something that is not JSON"
    }));

    return res.status(response.status).json(data);
  } catch (err) {
    console.error("Store signup forward failed:", err);

    return res.status(502).json({
      error: "Could not reach the Discord service",
      details: err.message
    });
  }
});

function displayValue(value) {
  if (Array.isArray(value)) {
    return value.map((v) => asText(v)).filter(Boolean).join(", ");
  }

  return asText(value);
}

function moneyValue(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  const n = Number(raw);

  if (!Number.isFinite(n)) return displayValue(value) || "";

  return new Intl.NumberFormat("nl-NL", {
    style: "currency",
    currency: "EUR"
  }).format(n);
}

function eurNumber(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  const n = Number(raw);

  if (!Number.isFinite(n)) return 0;

  return Math.round(n * 100) / 100;
}

function mollieAmount(value) {
  return eurNumber(value).toFixed(2);
}

async function mollieRequest(pathname, options = {}) {
  if (!MOLLIE_API_KEY) {
    throw new Error("Missing MOLLIE_API_KEY");
  }

  const response = await fetch(`https://api.mollie.com/v2${pathname}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${MOLLIE_API_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      data.detail ||
      data.title ||
      data.message ||
      "Mollie request failed"
    );
  }

  return data;
}

async function mollieReportingRequest(pathname, options = {}) {
  if (!MOLLIE_REPORTING_TOKEN) {
    throw new Error("Missing MOLLIE_REPORTING_TOKEN");
  }

  const response = await fetch(`https://api.mollie.com/v2${pathname}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${MOLLIE_REPORTING_TOKEN}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(
      data.detail ||
      data.title ||
      data.message ||
      `Mollie reporting request failed with status ${response.status}`
    );

    error.statusCode = response.status;
    error.mollieResponse = data;

    throw error;
  }

  return data;
}

function requireAdminSyncSecret(req, res, next) {
  if (!ADMIN_SYNC_SECRET) {
    return res.status(500).json({
      error: "Missing ADMIN_SYNC_SECRET"
    });
  }

  const authorization = asText(req.headers.authorization);
  const expected = `Bearer ${ADMIN_SYNC_SECRET}`;

  if (authorization !== expected) {
    return res.status(401).json({
      error: "Unauthorized"
    });
  }

  next();
}

function mollieEmbeddedItems(data, key) {
  const items = data?._embedded?.[key];
  return Array.isArray(items) ? items : [];
}

function amountNumber(amountObject) {
  const value =
    amountObject && typeof amountObject === "object"
      ? amountObject.value
      : amountObject;

  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : 0;
}

function rawAmountNumber(amountObject) {
  const value =
    amountObject && typeof amountObject === "object"
      ? amountObject.value
      : amountObject;

  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function firstMollieDate(...values) {
  for (const value of values) {
    if (!value) continue;

    const date = new Date(value);

    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }

  return "";
}

async function listAllSettlementPayments(settlementId) {
  const payments = [];
  let from = "";

  do {
    const params = new URLSearchParams({
      limit: "250",
      sort: "asc"
    });

    if (from) {
      params.set("from", from);
    }

    if (MOLLIE_PROFILE_ID) {
      params.set("profileId", MOLLIE_PROFILE_ID);
    }

    const data = await mollieReportingRequest(
      `/settlements/${encodeURIComponent(settlementId)}/payments?${params.toString()}`
    );

    const pagePayments = mollieEmbeddedItems(data, "payments");
    payments.push(...pagePayments);

    const nextHref = data?._links?.next?.href || "";

    if (!nextHref || pagePayments.length === 0) {
      from = "";
      continue;
    }

    const nextUrl = new URL(nextHref);
    const nextFrom = nextUrl.searchParams.get("from") || "";

    from = nextFrom && nextFrom !== from ? nextFrom : "";
  } while (from);

  return payments;
}

async function loadPaymentBatchIndex() {
  const records = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
    .select({
      fields: [
        "Batch ID",
        "Amount",
        "Mollie Payment ID",
        "Mollie Payment Link ID",
        "Payment Status",
        "Order Numbers",
        "Settlement ID",
        "Settlement Status",
        "Settlement Reference",
        "Mollie Settlement Synced At"
      ]
    })
    .all();

  const byMolliePaymentId = new Map();

  // A batch paid through a payment link has no payment id on it: Mollie
  // calls the webhook with the link's id, and until 22-09-2026 nothing was
  // stored then (PAYB-000112 to -000118 and every Member WTB paid in the KC
  // portal). The settlement's payment still carries the link it came from
  // and the "PAYB-" number in its description, so the batch is found by
  // those as well - see findBatchForSettlementPayment.
  byMolliePaymentId.byLinkId = new Map();
  byMolliePaymentId.byBatchId = new Map();

  for (const record of records) {
    const molliePaymentId = displayValue(
      record.fields["Mollie Payment ID"]
    );

    const entry = {
      record_id: record.id,
      mollie_payment_id: molliePaymentId,
      batch_id:
        displayValue(record.fields["Batch ID"]) ||
        record.id,
      amount: eurNumber(record.fields["Amount"]),
      payment_status: displayValue(
        record.fields["Payment Status"]
      ),
      order_numbers: displayValue(
        record.fields["Order Numbers"]
      ),
      current_settlement_id: displayValue(
        record.fields["Settlement ID"]
      ),
      current_settlement_status: displayValue(
        record.fields["Settlement Status"]
      ),
      current_settlement_reference: displayValue(
        record.fields["Settlement Reference"]
      ),
      settlement_synced_at: displayValue(
        record.fields["Mollie Settlement Synced At"]
      )
    };

    // A pl_ id in this field (the KC portal wrote those) is a link, not a
    // payment.
    if (molliePaymentId.startsWith("tr_")) {
      byMolliePaymentId.set(molliePaymentId, entry);
    }

    const linkId = displayValue(record.fields["Mollie Payment Link ID"]) ||
      (molliePaymentId.startsWith("pl_") ? molliePaymentId : "");

    if (linkId) byMolliePaymentId.byLinkId.set(linkId, entry);
    if (entry.batch_id) byMolliePaymentId.byBatchId.set(entry.batch_id, entry);
  }

  return byMolliePaymentId;
}

/*
 * The batch a payment in a settlement belongs to: by its payment id, else by
 * the payment link it was paid through, else by the "PAYB-000123" in its
 * description. `via` says which, so the sync can write the payment id onto a
 * batch that did not have it yet.
 */
function findBatchForSettlementPayment(batchIndex, payment) {
  const paymentId = asText(payment?.id);
  const byId = batchIndex.get(paymentId);
  if (byId) return { batch: byId, via: "payment" };

  const linkId = asText(payment?.paymentLinkId);
  const byLink = linkId ? batchIndex.byLinkId?.get(linkId) : null;
  if (byLink) return { batch: byLink, via: "link" };

  const batchNumber = asText(payment?.description).match(/PAYB-\d+/)?.[0] || "";
  const byNumber = batchNumber ? batchIndex.byBatchId?.get(batchNumber) : null;
  if (byNumber) return { batch: byNumber, via: "description" };

  return { batch: null, via: "" };
}

function normalizeSettlementPreview(settlement) {
  const status = asText(settlement?.status);

  const settlementStatus =
    status === "paidout" || status === "paid"
      ? "Paid"
      : "Pending";

  const netAmount = amountNumber(settlement?.amount);

  return {
    id: asText(settlement?.id),
    reference: asText(settlement?.reference),
    mollie_status: status,
    airtable_status: settlementStatus,
    currency:
      asText(settlement?.amount?.currency) ||
      "EUR",
    net_amount: netAmount,
    created_at: firstMollieDate(
      settlement?.createdAt
    ),
    settled_at: firstMollieDate(
      settlement?.settledAt,
      settlement?.paidOutAt
    ),
    payout_date: firstMollieDate(
      settlement?.paidOutAt,
      settlement?.settledAt
    )
  };
}

function getSettlementFinancialSummary(settlement) {
  let grossAmount = 0;
  let feeAmount = 0;
  let invoiceReference = "";

  const periods = settlement?.periods;

  if (!periods || typeof periods !== "object" || Array.isArray(periods)) {
    return {
      grossAmount: 0,
      feeAmount: 0,
      netAmount: amountNumber(settlement?.amount),
      invoiceReference: ""
    };
  }

  for (const yearData of Object.values(periods)) {
    if (!yearData || typeof yearData !== "object") continue;

    for (const monthData of Object.values(yearData)) {
      if (!monthData || typeof monthData !== "object") continue;

      const revenueRows = Array.isArray(monthData.revenue)
        ? monthData.revenue
        : [];

      const costRows = Array.isArray(monthData.costs)
        ? monthData.costs
        : [];

      for (const revenue of revenueRows) {
        grossAmount += rawAmountNumber(
          revenue?.amountGross || revenue?.amountNet
        );
      }

      for (const cost of costRows) {
        feeAmount += rawAmountNumber(
          cost?.amountGross || cost?.amountNet
        );
      }

      if (!invoiceReference && monthData.invoiceReference) {
        invoiceReference = asText(monthData.invoiceReference);
      }
    }
  }

  return {
    grossAmount: Math.round(grossAmount * 100) / 100,
    feeAmount: Math.round(feeAmount * 100) / 100,
    netAmount: amountNumber(settlement?.amount),
    invoiceReference
  };
}

function mapSettlementStatus(statusValue) {
  const status = asText(statusValue).toLowerCase();

  if (status === "paidout" || status === "paid") {
    return "Paid";
  }

  if (
    status === "failed" ||
    status === "failure"
  ) {
    return "Failed";
  }

  if (
    status === "cancelled" ||
    status === "canceled"
  ) {
    return "Cancelled";
  }

  return "Pending";
}

function chunkArray(items, size = 10) {
  const chunks = [];

  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }

  return chunks;
}

function isoNow() {
  return new Date().toISOString();
}

function normalizePaymentBatch(record) {
  const f = record.fields || {};

  return {
    id: record.id,
    batch_id: displayValue(f["Batch ID"]) || record.id,
    store: displayValue(f["Store"]),
    linked_orders: Array.isArray(f["Linked Orders"]) ? f["Linked Orders"] : [],
    order_numbers: displayValue(f["Order Numbers"]),
    amount: moneyValue(f["Amount"]),
    payment_link: displayValue(f["Payment Link"]),
    mollie_payment_id: displayValue(f["Mollie Payment ID"]),
    payment_status: displayValue(f["Payment Status"]),
    payment_provider: displayValue(f["Payment Provider"]),
    created_at: dateValue(f["Created At"]),
    paid_at: dateValue(f["Paid At"])
  };
}

function dateValue(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return "";

  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return displayValue(value);

  return d.toLocaleDateString("nl-NL");
}

function getAllocatedSupplierShippingStatus(f) {
  const supplierStatus = displayValue(f["Supplier Shipping Status"]);
  if (supplierStatus) return supplierStatus;

  /*
   * A consignor pair that comes to our warehouse first (an inbound batch,
   * or a single inbound label): the store follows it to Huizen here, on the
   * same words as a StockX or GOAT pair.
   */
  const inboundStatus = displayValue(f["Inbound Status"]);
  const inboundTracking = displayValue(f["Inbound Tracking Number"]);

  if (inboundStatus === "Received") return "Order received by Lojiq";
  if (inboundStatus === "In Batch") return "Order is being prepaired";
  if (inboundStatus === "Awaiting Shipment" || inboundStatus === "In Transit") {
    return inboundTracking ? "Order shipped to Lojiq" : "Order is being prepaired";
  }

  const stockxStatus = displayValue(f["StockX Order Status"]);
  const stockxTrackingUrl = displayValue(f["StockX Tracking URL"]);
  const goatStatus = displayValue(f["GOAT Order Status"]);
  const goatTracking = displayValue(f["GOAT Tracking Number"]);

  const stockxMap = {
    "Order Confirmed": "Order is being prepaired",
    "Seller Preparing Shipment": "Order is being prepaired",
    "Order On Its Way to StockX": "Order is being prepaired",
    "Order Received at StockX for Verification": "Order is being prepaired",
    "Order StockX Verified": stockxTrackingUrl
      ? "Order shipped to Lojiq"
      : "Order is being prepaired",
    "Order Picked Up By Carrier": "Order shipped to Lojiq",
    "Your tracking link will be available after it has shipped.": "Order shipped to Lojiq",
    "Order Delivered!": "Order received by Lojiq"
  };

  const goatMap = {
    "Purchased": "Order is being prepaired",
    "Order Confirmed": "Order is being prepaired",
    "Shipped to GOAT": "Order is packed, waiting shipment to Lojiq",
    "Delivered to GOAT": "Order is packed, waiting shipment to Lojiq",
    "Order Packaged": "Order is packed, waiting shipment to Lojiq",
    "Shipped to You": "Order shipped to Lojiq"
  };

  if (stockxStatus) return stockxMap[stockxStatus] || stockxStatus;

  if (goatStatus === "Verified") {
    return goatTracking
      ? "Order shipped to Lojiq"
      : "Order is packed, waiting shipment to Lojiq";
  }

  if (goatStatus) return goatMap[goatStatus] || goatStatus;

  return "";
}

function getAllocatedTrackingNumber(f) {
  return (
    displayValue(f["StockX Tracking Number"]) ||
    displayValue(f["GOAT Tracking Number"]) ||
    displayValue(f["Inbound Tracking Number"])
  );
}

function linkedRecordIncludes(value, recordId) {
  return Array.isArray(value) && value.includes(recordId);
}

function looksLikeAirtableRecordId(value) {
  return /^rec[a-zA-Z0-9]{14}$/.test(asText(value));
}

async function findSellerRecordBySellerId(sellerIdValue) {
  const safeSellerId = escapeFormulaValue(sellerIdValue);

  const records = await airtable(AIRTABLE_SELLERS_TABLE)
    .select({
      fields: ["Seller ID", "Country Code"],
      filterByFormula: `TRIM({Seller ID} & '') = '${safeSellerId}'`,
      maxRecords: 1
    })
    .firstPage();

  return records[0] || null;
}

async function getSellerRecordFromValue(value) {
  const sellerValue = asText(value);
  if (!sellerValue) return null;

  if (looksLikeAirtableRecordId(sellerValue)) {
    return await airtable(AIRTABLE_SELLERS_TABLE).find(sellerValue);
  }

  return await findSellerRecordBySellerId(sellerValue);
}

async function getPreferredCourierFromOrderFields(fields) {
  const linkedSellerValues = Array.isArray(fields["Linked Seller ID"])
    ? fields["Linked Seller ID"]
    : [];

  const claimedSellerValues = Array.isArray(fields["Claimed Seller ID"])
    ? fields["Claimed Seller ID"]
    : [];

  const sellerValue = linkedSellerValues[0] || claimedSellerValues[0];

  if (!sellerValue) return "";

  const sellerRecord = await getSellerRecordFromValue(sellerValue);
  if (!sellerRecord) return "";
  
  const sellerId = asText(sellerRecord.fields["Seller ID"]);
  
  const forcedNlSellerIds = [
    "SE-00455",
    "SE-00781",
    "SE-00309",
    "SE-00537"
  ];
  
  const countryCode = forcedNlSellerIds.includes(sellerId)
    ? "NL"
    : asText(sellerRecord.fields["Country Code"]);
  
  if (!countryCode) return "";

  const routingRecords = await airtable(AIRTABLE_LABEL_REQUEST_ROUTING_TABLE)
    .select({
      fields: ["Country Code", "Preferred Courier"],
      filterByFormula: `TRIM({Country Code} & '') = '${escapeFormulaValue(countryCode)}'`,
      maxRecords: 1
    })
    .firstPage();

  return routingRecords.length
    ? asText(routingRecords[0].fields["Preferred Courier"])
    : "";
}

function getPortalStatus(fields, view) {
  const fulfillment = displayValue(fields["Fulfillment Status"]);
  const shipping = displayValue(fields["Shipping Status"]);

  // NEW - the Processing tab holds four different statuses, and which one
  // an order carries says nothing useful to a store: Confirmed, Claim
  // Processing, StockX Processing and GOAT Processing all mean the same
  // thing from their side - we are getting it. One word beats four that
  // need explaining.
  if (view === "processing") {
    return "Deal Processing";
  }

  if (view === "allocated") {
    if (fulfillment === "StockX Processing" || fulfillment === "Claim Processing") {
      return "Processing";
    }

    return fulfillment;
  }

  if (view === "shipped" || view === "fulfilled") {
    return shipping;
  }

  return fulfillment;
}

// =====================================================================
// Manual order intake - Member WTBs as a second source
//
// A store with an API gets its demand into Unfulfilled Orders Log. A store
// without one puts it there by hand, through a WTB or a Buy/Offer, and that
// same demand lands in Member WTBs instead.
//
// It is the same trade either way: we source it, we make an offer, it gets
// allocated, it ships. So the portal should not grow a second set of tabs -
// it should read a different table and hand the front-end the same rows.
//
// The two tables already speak the same language. Fulfillment Status,
// Shipping Status and Payment Status carry the same values, and where the
// order log has "Offer To Store", Member WTBs has "Offer To Buyer". The
// mapper below is therefore mostly a rename, not a translation.
//
// Member WTBs has no StockX or GOAT statuses and no Issue Status, so the
// views that depend on those return nothing rather than erroring.
// =====================================================================

const MEMBER_WTB_VIEW_FORMULAS = {
  open: `OR(
    {Fulfillment Status} = 'Pending',
    {Fulfillment Status} = 'Outsource'
  )`,

  // Member WTBs has no StockX or GOAT statuses, so this side of the
  // Processing tab is smaller - the tab is a list of statuses and each
  // source contributes the ones it has.
  processing: `OR(
    {Fulfillment Status} = 'Confirmed',
    {Fulfillment Status} = 'Claim Processing'
  )`,

  // "Offer To Buyer" is the Member WTBs counterpart of "Offer To Store":
  // the price we are asking the buyer, once the network has come back.
  //
  // CHANGED - "Current Lowest Offer" counts too. The Offers tab lists a
  // want-to-buy the moment a seller has offered on it; "Offer To Buyer" is
  // only filled in once the offer has actually been sent out, so counting
  // on that alone put a 0 over a table with rows in it.
  offers: `AND(
    OR(
      {Fulfillment Status} = 'Pending',
      {Fulfillment Status} = 'Outsource'
    ),
    OR(
      {Offer To Buyer} > 0,
      {Current Lowest Offer} > 0
    )
  )`,

  allocated: `{Fulfillment Status} = 'Allocated'`,

  label_requests: `{Fulfillment Status} = 'Requested Label'`,

  ready_to_ship: `{Fulfillment Status} = 'Ready to Ship'`,

  shipped: `AND(
    OR(
      {Fulfillment Status} = 'Ready to Ship',
      {Fulfillment Status} = 'Fulfilled'
    ),
    {Shipping Status} = 'Shipped'
  )`,

  fulfilled: `AND(
    OR(
      {Fulfillment Status} = 'Ready to Ship',
      {Fulfillment Status} = 'Fulfilled'
    ),
    {Shipping Status} = 'Delivered'
  )`,

  // Payment Status here plays the part Invoice Status plays in the order
  // log. "Trusted" counts as settled: the deal proceeds unpaid on purpose.
  // See the note on the order side: expired, cancelled and failed all
  // still owe money, so they belong on the screen with the Pay button.
  open_payments: `AND(
    OR(
      {Fulfillment Status} = 'Requested Label',
      {Fulfillment Status} = 'Ready to Ship',
      {Fulfillment Status} = 'Fulfilled'
    ),
    OR(
      {Payment Status} = 'Pending',
      {Payment Status} = 'Requested',
      {Payment Status} = 'Awaiting Payment',
      {Payment Status} = 'Pending Payment',
      {Payment Status} = 'Expired',
      {Payment Status} = 'Cancelled',
      {Payment Status} = 'Failed'
    )
  )`,

  payment_history: `OR(
    {Payment Status} = 'Paid',
    {Payment Status} = 'Trusted'
  )`
};

// Views that only exist on the API side. A manual store has no StockX
// account, no inventory with us and no issue log, so these stay empty
// rather than throwing on a field that is not there.
// Per-store start date for the Fulfilled tab, keyed on the Merchants record
// id. Orders delivered before it stay out of that tab and its count; every
// other view is unaffected.
const FULFILLED_VIEW_CUTOFF_BY_MERCHANT = {
  rec06TCmWGe4A9cPk: "2026-08-01" // Snrkickz
};

function fulfilledCutoffFormula(view, merchant, dateField) {
  const cutoff = view === "fulfilled" && FULFILLED_VIEW_CUTOFF_BY_MERCHANT[merchant?.id];

  if (!cutoff) return "";

  return `AND(
    {${dateField}} != BLANK(),
    NOT(IS_BEFORE({${dateField}}, DATETIME_PARSE('${cutoff}', 'YYYY-MM-DD')))
  )`;
}

const MEMBER_WTB_EMPTY_VIEWS = new Set([
  "issues",
  "inventory",
  "returns",
  "stockx_active_bids",
  "stockx_active_second_bids",
  "stockx_orders",
  "stockx_second_orders"
]);

// Which of the two order sources a store has, asked separately because a
// store can have both.
//
// This used to be one either/or, which decided what /api/orders returned.
// That works right up to the moment a merchant has both kinds, and then one
// list has to mean two things - so the source moved into the request and
// these only decide what a store is offered.
function merchantHasManualOrders(merchant = {}) {
  return merchant.order_intake === "manual" || merchant.order_intake === "both";
}

function merchantHasStoreOrders(merchant = {}) {
  return merchant.order_intake === "api" || merchant.order_intake === "both";
}

// The shop is where a store without an API integration puts its demand in by
// hand. A store that IS on the integration receives its orders through it, so
// a buy or an offer placed here would be demand nobody asked for - and these
// endpoints create it for real, by way of KC's /api/buying/requests.
//
// Hiding the nav link in the portal was never enforcement. The page and all
// four endpoints behind it were reachable by URL for every logged-in store.
function refuseShopForApiStore(merchant, res) {
  if (merchantHasManualOrders(merchant)) return false;

  res.status(403).json({ error: "The shop is not available for this store." });
  return true;
}

// The buyer on a Member WTB is a seller record, and Merchants already links
// to one through "Seller ID". No new field needed on either side.
function memberWtbBuyerFormula(merchant = {}) {
  const sellerIds = merchant.seller_ids || [];

  if (!sellerIds.length) return "";

  return `OR(${sellerIds
    .map((sellerId) => `FIND('${escapeFormulaValue(sellerId)}', ARRAYJOIN({Buyer Seller Record ID}))`)
    .join(",")})`;
}

/*
 * A want-to-buy is always supplied by a seller, and a seller is always quoted
 * the same window - so unlike a store order, where the bot works this out from
 * whichever source is filling it, there is nothing to derive here.
 *
 * Spelled exactly as the order log spells it, spaces around the dash included,
 * so the two read as one column and not as two conventions.
 */
const MEMBER_WTB_ETA = "24 - 72 hours";

function mapMemberWtbRecord(record, view, offerDates = new Map(), couriers = new Map()) {
  const f = record.fields || {};

  return {
    id: record.id,

    order_number: displayValue(f["Member WTB ID"]),
    product: displayValue(f["Product Name"]),
    sku: displayValue(f["SKU"]),
    size: displayValue(f["Size"]),
    brand: displayValue(f["Brand"]),
    selling_price: moneyValue(f["Max Price"]),
    date: dateValue(f["Date"]),

    offer: moneyValue(f["Offer To Buyer"]),
    offer_vat_type: displayValue(f["Lowest Offer VAT Type"]),
    eta: MEMBER_WTB_ETA,

    allocated_price: moneyValue(f["Final Buying Price"]),
    vat: moneyValue(f["Buying VAT Amount"]),
    invoice_price: moneyValue(f["Invoice Price"]),
    invoice_status: displayValue(f["Payment Status"]),
    // Same two keys as a store order, so the INVOICE button shows for a
    // want-to-buy as well; /api/invoices/:id checks the buyer first.
    has_invoice: Boolean(displayValue(f["Rompslomp Invoice ID"])),
    invoice_number: displayValue(f["Rompslomp Invoice Number"]),
    payment_link: displayValue(f["Payment Link"]),
    mollie_payment_id: displayValue(f["Mollie Payment ID"]),
    // FIXED - this read "Payment Confirmed At" while everything that marks a
    // want-to-buy paid writes "Paid At" - the webhook, the trusted-buyer path,
    // the store-order side. So Payment History showed a dash where the date
    // should be. The old field is kept as a fallback for anything paid before.
    paid_at: dateValue(f["Paid At"] || f["Payment Confirmed At"]),
    // CHANGED - "VAT Type" here is the VAT of the offer we buy at, not what
    // the store is invoiced. On MWTB-000388 it says VAT0 because the
    // supplying seller sells VAT0, while the buyer is Dutch and the invoice
    // is computed at 21% - the column contradicted the money next to it.
    //
    // Same rule as the API side, deliberately: margin goods cannot be sold
    // on with VAT, everything else follows the buyer's country. One rule for
    // both intakes matters more than a cleverer rule per intake; two rules
    // is how they drift apart.
    vat_type: (() => {
      const offerVatType = displayValue(f["VAT Type"]);
      const buyerCountry = displayValue(f["Buyer Country"]).toLowerCase();

      if (offerVatType === "Margin") return "Margin";

      return buyerCountry === "netherlands" ? "VAT21" : "VAT0";
    })(),

    fulfillment_status: displayValue(f["Fulfillment Status"]),
    shipping_status: displayValue(f["Shipping Status"]),

    // Same rule as the API side, through the same function - a status the
    // store sees should not depend on which table it came out of.
    status: getPortalStatus(f, view),

    tracking_number: displayValue(f["Tracking Number"]),
    tracking_url: displayValue(f["Tracking URL"]),

    // Present so the front-end finds the keys it looks for; Member WTBs
    // simply has no equivalent. Leaving them undefined would make every
    // reader guard for it.
    active_bid: "",
    second_active_bid: "",
    buying_price: "",
    order_status: "",
    second_buying_price: "",
    second_extra_profit: "",
    second_stockx_order_number: "",
    second_order_status: "",
    // CHANGED - was blank because a want-to-buy has no "Offer Sent At" of
    // its own. It does have an offer, and that offer has a date.
    offer_date: dateValue(offerDates.get(record.id)),
    // CHANGED - was hardcoded empty, on the reading that a want-to-buy has no
    // equivalent. It has one, only a step further away: the consignor sits on
    // the unit filling it rather than on the row. See fetchMemberWtbCouriers.
    preferred_courier: couriers.get(record.id) || "",
    supplier_shipping_status: "",
    warehouse_tracking: "",
    issue_status: "",
    issue_notes: ""
  };
}

/*
 * When the offer on each want-to-buy came in.
 *
 * A store order carries "Offer Sent At" on the order itself. A want-to-buy
 * does not, but the seller offer it points at has an "Offer Date" - so the
 * column can be filled after all, it just needs one hop.
 *
 * One query for the whole page rather than one per row: a page is at most a
 * few dozen records, and a request each would make the tab visibly slower
 * for a column nobody waits on.
 */
async function fetchMemberWtbOfferDates(records) {
  const offerIds = [
    ...new Set(
      (records || [])
        .map((record) => (record.fields?.["Current Lowest Seller Offer"] || [])[0])
        .filter(Boolean)
    )
  ];

  if (!offerIds.length) return new Map();

  const url = new URL(
    `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent("Seller Offers")}`
  );

  url.searchParams.set(
    "filterByFormula",
    `OR(${offerIds.map((id) => `RECORD_ID() = '${id}'`).join(",")})`
  );

  url.searchParams.append("fields[]", "Offer Date");
  url.searchParams.set("pageSize", "100");

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${AIRTABLE_TOKEN}` }
  });

  if (!response.ok) {
    // Non-fatal: the column falls back to a dash, which is what it showed
    // before this existed. A failing lookup must not empty the whole tab.
    console.error("Could not read offer dates for the want-to-buys:", response.status);

    return new Map();
  }

  const data = await response.json();

  const dateByOffer = new Map(
    (data.records || []).map((offer) => [offer.id, offer.fields?.["Offer Date"]])
  );

  const byWtb = new Map();

  for (const record of records || []) {
    const offerId = (record.fields?.["Current Lowest Seller Offer"] || [])[0];
    if (!offerId) continue;

    const when = dateByOffer.get(offerId);
    if (when) byWtb.set(record.id, when);
  }

  return byWtb;
}

/*
 * Which courier each want-to-buy needs a label for.
 *
 * A store order carries the supplying seller on the order itself, which is
 * what getPreferredCourierFromOrderFields reads. A want-to-buy does not: the
 * consignor arrives with the unit that fills it, so the chain runs one step
 * longer - want-to-buy, unit, seller, country, routing table.
 *
 * Because that chain was missing, the Preferred Courier column was blank on
 * every want-to-buy in Label Requests while the same column was filled for
 * store orders beside it. A store then has to guess which carrier to buy a
 * label from, and a label for the wrong one is a pair nobody collects.
 *
 * Read in bulk rather than per row: three round trips for the whole page
 * instead of three per line. Non-fatal throughout - a lookup that fails
 * leaves the dash the column showed before, and never empties the tab.
 */
async function fetchMemberWtbCouriers(records, view) {
  const empty = new Map();

  // The only view with the column, and the only one worth the reads.
  if (view !== "label_requests") return empty;

  const unitIds = [
    ...new Set(
      (records || [])
        .map((record) => (record.fields?.["Linked Inventory Unit"] || [])[0])
        .filter(Boolean)
    )
  ];

  if (!unitIds.length) return empty;

  const readByIds = async (table, ids, fields) => {
    const url = new URL(
      `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent(table)}`
    );

    url.searchParams.set(
      "filterByFormula",
      `OR(${ids.map((id) => `RECORD_ID() = '${id}'`).join(",")})`
    );

    for (const field of fields) url.searchParams.append("fields[]", field);
    url.searchParams.set("pageSize", "100");

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${AIRTABLE_TOKEN}` }
    });

    if (!response.ok) {
      console.error(`Could not read ${table} for the courier column:`, response.status);
      return [];
    }

    return (await response.json()).records || [];
  };

  const units = await readByIds(AIRTABLE_INVENTORY_TABLE, unitIds, ["Seller ID"]);

  const sellerByUnit = new Map(
    units.map((unit) => [unit.id, (unit.fields?.["Seller ID"] || [])[0]])
  );

  const sellerIds = [...new Set([...sellerByUnit.values()].filter(Boolean))];

  if (!sellerIds.length) return empty;

  const sellers = await readByIds(AIRTABLE_SELLERS_TABLE, sellerIds, [
    "Seller ID",
    "Country Code"
  ]);

  // The four that ship out of our own warehouse route as Dutch whatever
  // their record says - the same list the store-order side keeps.
  const forcedNlSellerIds = ["SE-00455", "SE-00781", "SE-00309", "SE-00537"];

  const countryBySeller = new Map(
    sellers.map((seller) => [
      seller.id,
      forcedNlSellerIds.includes(asText(seller.fields?.["Seller ID"]))
        ? "NL"
        : asText(seller.fields?.["Country Code"])
    ])
  );

  const countryCodes = [...new Set([...countryBySeller.values()].filter(Boolean))];

  if (!countryCodes.length) return empty;

  const routingRecords = await airtable(AIRTABLE_LABEL_REQUEST_ROUTING_TABLE)
    .select({
      fields: ["Country Code", "Preferred Courier"],
      filterByFormula: `OR(${countryCodes
        .map((code) => `TRIM({Country Code} & '') = '${escapeFormulaValue(code)}'`)
        .join(",")})`
    })
    .all()
    .catch((err) => {
      console.error("Could not read the label request routing:", err.message);
      return [];
    });

  const courierByCountry = new Map(
    routingRecords.map((row) => [
      asText(row.fields["Country Code"]).trim(),
      asText(row.fields["Preferred Courier"])
    ])
  );

  const byWtb = new Map();

  for (const record of records || []) {
    const unitId = (record.fields?.["Linked Inventory Unit"] || [])[0];
    const courier = courierByCountry.get(countryBySeller.get(sellerByUnit.get(unitId)));

    if (courier) byWtb.set(record.id, courier);
  }

  return byWtb;
}

async function fetchMemberWtbOrders({ merchant, view, pageSize, offset, search = "" }) {
  const buyerFormula = memberWtbBuyerFormula(merchant);

  // No linked seller record means no way to tell which WTBs are theirs.
  // Returning nothing is right; guessing would show them someone else's.
  if (!buyerFormula || MEMBER_WTB_EMPTY_VIEWS.has(view)) {
    return { records: [], offset: "" };
  }

  const parts = [buyerFormula];
  const viewFormula = MEMBER_WTB_VIEW_FORMULAS[view];

  if (viewFormula) parts.push(viewFormula);

  const cutoffFormula = fulfilledCutoffFormula(view, merchant, "Date");
  if (cutoffFormula) parts.push(cutoffFormula);

  const searchFormula = airtableSearchFormula(search, MEMBER_WTB_SEARCH_FIELDS);
  if (searchFormula) parts.push(searchFormula);

  const url = new URL(
    `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent(AIRTABLE_MEMBER_WTBS_TABLE)}`
  );

  url.searchParams.set("filterByFormula", `AND(${parts.join(",")})`);
  url.searchParams.set("sort[0][field]", "Date");
  url.searchParams.set("sort[0][direction]", "desc");

  if (pageSize) url.searchParams.set("pageSize", String(pageSize));
  if (offset) url.searchParams.set("offset", offset);

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${AIRTABLE_TOKEN}` }
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data?.error?.message || "Airtable request failed");
  }

  return { records: data.records || [], offset: data.offset || "" };
}

async function countMemberWtbView({ merchant, view }) {
  if (MEMBER_WTB_EMPTY_VIEWS.has(view)) return 0;

  const buyerFormula = memberWtbBuyerFormula(merchant);

  if (!buyerFormula) return 0;

  const parts = [buyerFormula];
  const viewFormula = MEMBER_WTB_VIEW_FORMULAS[view];

  if (viewFormula) parts.push(viewFormula);

  const cutoffFormula = fulfilledCutoffFormula(view, merchant, "Date");
  if (cutoffFormula) parts.push(cutoffFormula);

  const records = await airtable(AIRTABLE_MEMBER_WTBS_TABLE)
    .select({
      fields: ["Member WTB ID"],
      filterByFormula: `AND(${parts.join(",")})`
    })
    .all();

  return records.length;
}

function buildOrderViewFormula(view, merchant = {}) {
  // CHANGED - "Confirmed" moved to the new Processing view. It sat here
  // because there was no tab between Open Orders and Allocated, not
  // because an accepted deal is still an open order.
  if (view === "open") {
    return `OR(
      {Fulfillment Status} = 'Pending',
      {Fulfillment Status} = 'Outsource'
    )`;
  }

  // NEW - everything between "we agreed the deal" and "a unit is ours".
  // getPortalStatus already labelled these statuses "Processing" inside
  // the Allocated tab, so the name is not new to the interface - it now
  // has a tab of its own instead of hiding inside another one.
  if (view === "processing") {
    // Dewu Processing: the Asia partner has the order and may still say no.
    const statuses = [
      "Confirmed",
      "Claim Processing",
      "Dewu Processing"
    ];

    // Same condition these carried in Allocated: a store with its own
    // dedicated account follows those orders in the StockX section.
    if (merchant.stockx_account_mode !== "DEDICATED_ACCOUNT") {
      statuses.push("StockX Processing");
    }

    if (merchant.goat_account_mode !== "DEDICATED_ACCOUNT") {
      statuses.push("GOAT Processing");
    }

    return `OR(${statuses
      .map((status) => `{Fulfillment Status} = '${status}'`)
      .join(",")})`;
  }

  if (view === "offers") {
    // A marketplace sale ("OBLIO Consignment") waits on its consignor, not on
    // the store. KC leaves it out of the list, so it is not counted either.
    return `AND(
      NOT(REGEX_MATCH({Order Source} & '', ' Consignment$')),
      OR(
        {Fulfillment Status} = 'Pending',
        {Fulfillment Status} = 'Outsource',
        AND({Fulfillment Status} = 'Dewu Processing', {Custom Offer} != BLANK())
      ),
      {Offer To Store} != BLANK(),
      OR(
        {Offer Denied?} = 0,
        {Offer Denied?} = BLANK()
      )
    )`;
  }

  // CHANGED - the three Processing statuses moved to their own view.
  // What is left is what the name says: a unit is assigned to this
  // order.
  if (view === "allocated") {
    return `OR(
      {Fulfillment Status} = 'Allocated',
      {Fulfillment Status} = 'Awaiting Label'
    )`;
  }

  if (view === "label_requests") {
    return `{Fulfillment Status} = 'Requested Label'`;
  }

  if (view === "open_payments") {
      /*
        CHANGED - a payment that expired, was cancelled or failed still
        has to be made, so it belongs here rather than in history.

        It used to sit only under Payment History, where nothing can be
        done with it. A link that ran out therefore took the order off
        the one screen with a Pay button on it, and the buyer had no way
        left to pay at all.
      */
    return `AND(
      OR(
        {Fulfillment Status} = 'Requested Label',
        {Fulfillment Status} = 'Ready to Ship',
        {Fulfillment Status} = 'Fulfilled'
      ),
      OR(
        {Invoice Status} = 'Pending',
        {Invoice Status} = 'Awaiting Payment',
        {Invoice Status} = 'Pending Payment',
        {Invoice Status} = 'Expired',
        {Invoice Status} = 'Cancelled',
        {Invoice Status} = 'Failed'
      )
    )`;
  }
  
  if (view === "payment_history") {
    // Only what is settled. An expired or cancelled payment moved to
    // Open Payments, where it can still be acted on.
    return `{Invoice Status} = 'Paid'`;
  }

  if (view === "ready_to_ship") {
    return `{Fulfillment Status} = 'Ready to Ship'`;
  }

  if (view === "shipped") {
    return `AND(
      OR(
        {Fulfillment Status} = 'Ready to Ship',
        {Fulfillment Status} = 'Fulfilled'
      ),
      {Shipping Status} = 'Shipped'
    )`;
  }

  if (view === "fulfilled") {
    return `AND(
      OR(
        {Fulfillment Status} = 'Ready to Ship',
        {Fulfillment Status} = 'Fulfilled'
      ),
      {Shipping Status} = 'Delivered'
    )`;
  }

  if (view === "issues") {
    return `NOT({Issue Status} = BLANK())`;
  }

  if (view === "stockx_active_bids") {
    return `AND(
      {Fulfillment Status} = 'Outsource',
      OR(
        {LastAction} = 'BID_IN_PROGRESS',
        {LastAction} = 'BID_CREATED',
        {LastAction} = 'BID_VERIFIED_STILL_LIVE',
        {LastAction} = 'BID_UPDATED'
      )
    )`;
  }

  if (view === "stockx_active_second_bids") {
    return `AND(
      OR(
        {Fulfillment Status} = 'Found',
        {Fulfillment Status} = 'StockX Processing'
      ),
      {Second Bid Flow Status} = 'SECOND_BID_PLACED'
    )`;
  }

  if (view === "stockx_orders") {
    return `AND(
      OR(
        {Fulfillment Status} = 'Found',
        {Fulfillment Status} = 'StockX Processing'
      ),
      OR(
        {LastAction} = 'ORDER_PLACED',
        {LastAction} = 'FIRST_ORDER_PLACED'
      )
    )`;
  }

  if (view === "stockx_second_orders") {
    return `AND(
      OR(
        {Fulfillment Status} = 'Found',
        {Fulfillment Status} = 'StockX Processing'
      ),
      {SecondLastAction} = 'SECOND_ORDER_PLACED'
    )`;
  }

  return "";
}

const ORDER_FIELDS = [
  "Shopify Order Number",
  "Shopify Product Name",
  "SKU",
  "Size",
  "Brand",
  "Selling Price",
  "Order Date",
  "Offer To Store",
  "Offer Sent At",
  "Offer VAT Type",
  "Estimated Time",
  "Final Buying Price",
  "Buying VAT Amount",
  "Invoice Price (VAT Included)",
  "VAT Type",
  "Client Country",
  "Fulfillment Status",
  "Shipping Status",
  "GOAT Tracking Number",
  "Tracking Number",
  "Tracking URL"
];

const merchantCache = new Map();
const countsCache = new Map();

// One merchant now has a counts entry per section, so clearing "the" entry
// is no longer a single delete. Everything that changes something goes
// through here instead of guessing the key.
function clearCountsForMerchant(merchantId) {
  const prefix = `counts:${merchantId}`;

  for (const key of countsCache.keys()) {
    if (key === prefix || key.startsWith(`${prefix}:`)) countsCache.delete(key);
  }
}
const ordersCache = new Map();

const CACHE_TTL_MS = 60 * 1000;
const ORDERS_CACHE_TTL_MS = 15 * 1000;

async function getCachedMerchant(merchantId) {
  const cached = merchantCache.get(merchantId);

  if (cached && Date.now() - cached.createdAt < CACHE_TTL_MS) {
    return cached.merchant;
  }

  const merchantRecord = await airtable(AIRTABLE_MERCHANTS_TABLE).find(merchantId);
  const merchant = normalizeMerchant(merchantRecord);

  merchantCache.set(merchantId, {
    createdAt: Date.now(),
    merchant
  });

  return merchant;
}

/* ------------------------------------------------------------------ *
 * The shop's own shelf, and what it asks for things
 *
 * A store sees every pair of ours that stands in its shop, with the price
 * that is on it today, and may take over the pricing of any of them. Auto
 * means Lojiq works it out - from the consignor's ask today, from the
 * market later. Custom means the shop named a number, and that number
 * wins until it says otherwise.
 *
 * Reading and writing go straight to Supabase, which is where the listings
 * live. Shopify is not touched from here: the consignment push carries the
 * price over on its next pass, within half an hour.
 * ------------------------------------------------------------------ */

/*
 * Which store is asking - from the signed session only.
 *
 * CHANGED - these endpoints took merchant_id from the browser, so anyone who
 * typed another store's record id could read and price its shelf. With the
 * catalogue a store can also create and switch off products in its Shopify,
 * which must never rest on a number the browser sends. A store still logged
 * in the old way is asked to log in once more.
 */
async function shelfMerchantId(req, res) {
  const merchant = await apiAccess.merchantFor(req);

  if (!merchant) {
    res.status(401).json({ error: "Please log in again.", login: "/?next=shelf" });
    return null;
  }

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    res.status(503).json({ error: "This service has no Supabase configuration." });
    return null;
  }

  return merchant.id;
}

async function supabaseCall(path, init = {}) {
  const response = await fetch(`${SUPABASE_URL.replace(/[/]+$/, "")}/rest/v1/${path}`, {
    ...init,
    headers: { ...supabaseHeaders(), ...(init.headers || {}) }
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Supabase answered ${response.status}: ${body.slice(0, 200)}`);
  }

  const text = await response.text();

  return text ? JSON.parse(text) : null;
}

const supabaseRpc = (name, args) =>
  supabaseCall(`rpc/${name}`, { method: "POST", body: JSON.stringify(args) });

function catalogueSku(value) {
  return asText(value).toUpperCase().replace(/\s+/g, "");
}

function supabaseHeaders() {
  return {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json"
  };
}

/*
 * Whether we price this shop at all.
 *
 * With Price Sync off the shop sets its own prices in Shopify and we never
 * touch them, so a custom price here would be a number nobody reads. Better
 * to say so than to let a store think it has set something.
 */
async function storePricingFlags(merchantId) {
  const record = await airtable(AIRTABLE_MERCHANTS_TABLE).find(merchantId).catch(() => null);
  const fields = record?.fields || {};

  const access = autopricingAccess(fields);

  return {
    price_sync: Boolean(fields["Price Sync?"]),
    product_sync: Boolean(fields["Product Sync?"]),
    // Autopricing per product in My products: the subscription, or the free products.
    autopricing: access.subscribed || access.free,
    autopricing_subscribed: access.subscribed,
    autopricing_free: FREE_AUTOPRICING
  };
}

/*
 * The shop's shelf, as shoes.
 *
 * Every size of every pair on one flat list is a thousand lines of the same
 * four shoes, which is unreadable and tells a store nothing it wants to
 * know. One line per style, with how many sizes stand in the shop and what
 * they cost; the sizes themselves come down only when a style is opened.
 *
 * Grouping happens in the database. Doing it here would mean reading the
 * whole shelf over PostgREST, which hands back a thousand rows at a time and
 * says nothing about the rest - the mistake that put an arbitrary thousand
 * rows on this screen in the first place.
 */
app.get("/api/listings", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return res.status(503).json({ error: "This service has no Supabase configuration." });
    }

    const search = asText(req.query.search).trim();

    const response = await fetch(`${SUPABASE_URL.replace(/[/]+$/, "")}/rest/v1/rpc/store_shelf_products`, {
      method: "POST",
      headers: supabaseHeaders(),
      body: JSON.stringify({ p_merchant: merchantId, p_search: search || null })
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Supabase answered ${response.status}: ${body.slice(0, 200)}`);
    }

    const rows = await response.json();
    const products = Array.isArray(rows) ? rows : [];
    const flags = await storePricingFlags(merchantId);

    res.json({
      ok: true,
      ...flags,
      products: products.length,
      pairs: products.reduce((sum, row) => sum + Number(row.pairs || 0), 0),
      styles: products.map((row) => ({
        sku: asText(row.sku),
        name: asText(row.name) || asText(row.sku),
        brand: asText(row.brand),
        picture: asText(row.picture),
        pairs: Number(row.pairs || 0),
        custom_pairs: Number(row.custom_pairs || 0),
        price_low: row.price_low === null ? null : Number(row.price_low),
        price_high: row.price_high === null ? null : Number(row.price_high),
        custom_low: row.custom_low === null ? null : Number(row.custom_low),
        custom_high: row.custom_high === null ? null : Number(row.custom_high)
      }))
    });
  } catch (err) {
    console.error("Failed to read the store's shelf:", err);
    res.status(500).json({ error: "Could not read the listings", details: err.message });
  }
});

/*
 * The sizes of one shoe, for when a store opens it.
 *
 * Keyed on the tidied style code, the same way the shelf groups. A read on
 * the spelling as the shop writes it has to fall back on an index over every
 * store's catalogue and takes thirteen seconds for nineteen rows.
 */
app.get("/api/listings/sizes", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);
    const sku = asText(req.query.sku).trim();

    if (!merchantId) return;
    if (!sku) return res.status(400).json({ error: "sku is required" });
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return res.status(503).json({ error: "This service has no Supabase configuration." });
    }

    const response = await fetch(`${SUPABASE_URL.replace(/[/]+$/, "")}/rest/v1/rpc/store_shelf_sizes`, {
      method: "POST",
      headers: supabaseHeaders(),
      body: JSON.stringify({ p_merchant: merchantId, p_sku: sku })
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Supabase answered ${response.status}: ${body.slice(0, 200)}`);
    }

    const rows = await response.json();

    res.json({
      ok: true,
      sku,
      sizes: (Array.isArray(rows) ? rows : []).map((row) => ({
        id: row.id,
        size: asText(row.size),
        price: row.price === null ? null : Number(row.price),
        custom_price: row.custom_price === null ? null : Number(row.custom_price),
        mode: asText(row.mode) || "auto",
        set_at: row.set_at || null
      }))
    });
  } catch (err) {
    console.error("Failed to read a shoe's sizes:", err);
    res.status(500).json({ error: "Could not read the sizes", details: err.message });
  }
});

/*
 * A price, for one size or for a whole shoe.
 *
 * A store thinks in shoes: "this hoodie is 120 with us" is one decision, not
 * thirty-one. Naming the style sets every size of it standing in the shop;
 * naming a row sets that single size, which is how an odd size gets its own
 * number afterwards.
 *
 * Auto hands the pair back to us, and the custom price is cleared rather
 * than kept, because a number that is not in force is a number somebody will
 * later believe.
 *
 * The merchant is part of every match, so one shop can never price another's
 * shelf by guessing an id or a style code.
 */
app.post("/api/listings/price", express.json({ limit: "10kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const mode = asText(req.body?.mode).toLowerCase();
    const id = Number(req.body?.id);
    const sku = asText(req.body?.sku).trim();
    const oneSize = Number.isFinite(id);

    if (!oneSize && !sku) return res.status(400).json({ error: "Name a listing or a shoe." });

    // own: the shop prices the size itself, even with Price Sync on.
    if (!["auto", "custom", "own"].includes(mode)) {
      return res.status(400).json({ error: "mode is auto, custom or own" });
    }

    const price = Number(req.body?.price);

    if (mode === "custom" && !(price > 0)) {
      return res.status(400).json({ error: "A custom price needs an amount." });
    }

    const response = await fetch(`${SUPABASE_URL.replace(/[/]+$/, "")}/rest/v1/rpc/store_shelf_set_price`, {
      method: "POST",
      headers: supabaseHeaders(),
      body: JSON.stringify({
        p_merchant: merchantId,
        p_sku: oneSize ? null : sku,
        p_id: oneSize ? id : null,
        p_mode: mode,
        p_price: mode === "custom" ? Math.round(price * 100) / 100 : null
      })
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Supabase answered ${response.status}: ${body.slice(0, 200)}`);
    }

    const answer = await response.json();
    const changed = Number(answer?.changed || 0);

    if (!changed) return res.status(404).json({ error: "That is not on this store's shelf." });

    res.json({
      ok: true,
      mode,
      changed,
      custom_price: mode === "custom" ? Math.round(price * 100) / 100 : null
    });
  } catch (err) {
    console.error("Failed to set a listing price:", err);
    res.status(500).json({ error: "Could not save the price", details: err.message });
  }
});

/* ------------------------------------------------------------------ *
 * The store catalogue
 *
 * Two lists. "Mine": every product in the store's own Shopify, active ones
 * first, with how much of it we hold in consignment. "Add": consignment
 * stock of ours the store does not carry yet, newest first. From there a
 * store adds a product, or unlinks / switches off one it has; the
 * consignment push carries those choices out on its next pass.
 *
 * Both lists read summary tables of one row per product - grouping the
 * variant table per page view took 108 seconds for a big store.
 * ------------------------------------------------------------------ */

const CATALOGUE_PAGE = 60;

function pageArgs(req) {
  return {
    p_limit: Math.min(Math.max(Number(req.query.limit) || CATALOGUE_PAGE, 1), 200),
    p_offset: Math.max(Number(req.query.offset) || 0, 0)
  };
}

/*
 * A store's whole catalogue, kept a minute per store: My products reads it on
 * every search keystroke to sort it (catalogueMine.js). Changes to it come
 * from the daily product sync, so a minute old is current.
 */
const catalogueCache = new Map();

function catalogueRows(merchantId) {
  let read = catalogueCache.get(merchantId);
  if (!read) {
    read = cachedRead(() => readAllRows(`store_catalogue_products?select=*&merchant_record_id=eq.${encodeURIComponent(merchantId)}&order=shopify_product_id.asc`), 60 * 1000);
    catalogueCache.set(merchantId, read);
  }
  return read();
}

/*
 * What store_catalogue_mine added to a catalogue row, for one page: how many
 * sizes and pairs we hold of it, and the store's choice on it.
 */
async function mineDetails(rows) {
  if (!rows.length) return rows;

  const merchantId = rows[0].merchant_record_id;
  const skus = [...new Set(rows.map((r) => normSku(r.sku)).filter(Boolean))];
  const list = encodeURIComponent(skus.map((s) => `"${s.replace(/"/g, "")}"`).join(","));
  const [stock, choices] = await Promise.all([
    skus.length ? readAllRows(`consignment_stock_levels?select=sku,stock_level&stock_level=gt.0&sku=in.(${list})&order=sku.asc`).catch(() => []) : [],
    skus.length
      ? supabaseCall(`store_catalogue_choices?select=sku,choice,photos,status&merchant_record_id=eq.${encodeURIComponent(merchantId)}&sku=in.(${list})`).catch(() => [])
      : []
  ]);

  const ours = new Map();
  for (const r of stock) {
    const sku = normSku(r.sku);
    const o = ours.get(sku) || { our_sizes: 0, our_pairs: 0 };
    o.our_sizes += 1;
    o.our_pairs += Number(r.stock_level) || 0;
    ours.set(sku, o);
  }
  const choiceOf = new Map((choices || []).map((c) => [normSku(c.sku), c]));

  return rows.map((row) => {
    const o = ours.get(normSku(row.sku));
    const c = choiceOf.get(row.sku) || choiceOf.get(normSku(row.sku));
    return {
      ...row,
      our_sizes: o ? o.our_sizes : null,
      our_pairs: o ? o.our_pairs : null,
      choice: c?.choice ?? null,
      photos: c?.photos ?? null,
      choice_status: c?.status ?? null
    };
  });
}

app.get("/api/catalogue/mine", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const status = ["active", "inactive"].includes(asText(req.query.status)) ? asText(req.query.status) : null;
    const ours = ["yes", "no"].includes(asText(req.query.ours)) ? asText(req.query.ours) : null;

    const [all, flags, stock] = await Promise.all([
      catalogueRows(merchantId),
      storePricingFlags(merchantId),
      ours ? catalogueStock().catch(() => []) : []
    ]);

    // Brand, then model, then name (catalogueMine.js); details only for the page shown.
    const sorted = sortMine(all || [], {
      search: asText(req.query.search).trim(),
      status,
      ours,
      held: new Set(stock.map((p) => normSku(p.sku)))
    });
    const { p_limit, p_offset } = pageArgs(req);
    const page = { total: sorted.total, active: sorted.active, items: await mineDetails(sorted.rows.slice(p_offset, p_offset + p_limit)) };
    page.items = await withPriceModes(merchantId, page.items, flags);

    // "Autopricing from": the lowest price autopricing sets, next to the shop's own "from".
    if (flags.autopricing) {
      const skus = [...new Set(page.items.map((i) => catalogueSku(i.sku)).filter(Boolean))];
      const prices = await autopricingPricesFor(merchantId, skus).catch(() => null);
      flags.autopricing_ready = Boolean(prices);
      for (const item of page.items) {
        const sizes = prices?.get(catalogueSku(item.sku));
        const set = sizes ? [...sizes.values()].filter((v) => v > 0) : [];
        item.autopricing_from = set.length ? Math.min(...set) : null;
      }
    }

    res.json({ ok: true, ...flags, ...page });
  } catch (err) {
    console.error("Failed to read the catalogue:", err);
    res.status(500).json({ error: "Could not read your catalogue", details: err.message });
  }
});

/*
 * How each product on a page of My products is priced, as the store picks it:
 *
 *   autopricing  the product is live in autopricing
 *   shopify      Price Sync is off: the price in Shopify is the store's
 *   lojiq        every size on auto: a size gets our price while it carries
 *                our stock, and keeps the store's price while it does not
 *   custom       every size keeps the store's own price (own or custom)
 *   mixed        some of each - set per size in the side panel
 */
async function withPriceModes(merchantId, items, flags) {
  if (!items.length) return items;

  const forStore = `merchant_record_id=eq.${encodeURIComponent(merchantId)}`;
  const inList = (values) => encodeURIComponent(values.map((v) => `"${String(v).replace(/"/g, "")}"`).join(","));
  const ids = [...new Set(items.map((i) => asText(i.shopify_product_id)).filter(Boolean))];
  const skus = [...new Set(items.map((i) => catalogueSku(i.sku)).filter(Boolean))];

  const [rows, live] = await Promise.all([
    flags.price_sync && ids.length
      ? readAllRows(`store_listings?select=shopify_product_id,price_mode&${forStore}&status=eq.active&shopify_product_id=in.(${inList(ids)})&order=id.asc`)
      : [],
    skus.length
      ? supabaseCall(`autoprice_live?select=sku&${forStore}&sku=in.(${inList(skus)})`).catch(() => [])
      : []
  ]);

  const modes = new Map();
  const priced = new Map();
  for (const row of rows) {
    const id = asText(row.shopify_product_id);
    if (!modes.has(id)) modes.set(id, new Set());
    modes.get(id).add(asText(row.price_mode) === "auto" ? "lojiq" : "custom");
    priced.set(id, (priced.get(id) || 0) + 1);
  }

  const isLive = new Set((live || []).map((r) => catalogueSku(r.sku)));

  return items.map((item) => {
    const seen = modes.get(asText(item.shopify_product_id));
    let mode;

    if (isLive.has(catalogueSku(item.sku))) mode = "autopricing";
    else if (!flags.price_sync) mode = "shopify";
    else if (!seen || !seen.size) mode = "lojiq";
    else mode = seen.size > 1 ? "mixed" : [...seen][0];

    return { ...item, price_mode: mode, priced_sizes: priced.get(asText(item.shopify_product_id)) || 0, model: modelFor(item.name) || "" };
  });
}

/*
 * One price mode for one or more products (My products, the select per row
 * and "Set pricing" for a selection):
 *
 *   lojiq        sizes we hold follow our stock price; out of autopricing
 *   custom       the store's own price stays on every size; out of autopricing
 *   autopricing  live in autopricing, sizes back on auto so it prices them all
 *   shopify      out of autopricing (Price Sync off: Shopify is theirs)
 */
app.post("/api/catalogue/price-mode", express.json({ limit: "50kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const mode = asText(req.body?.mode).toLowerCase();
    const skus = [...new Set((Array.isArray(req.body?.skus) ? req.body.skus : []).map(catalogueSku).filter(Boolean))].slice(0, 500);
    const productIds = [...new Set((Array.isArray(req.body?.product_ids) ? req.body.product_ids : []).map(asText).filter((id) => /^\d+$/.test(id)))].slice(0, 500);

    if (!["lojiq", "custom", "autopricing", "shopify"].includes(mode)) {
      return res.status(400).json({ error: "mode is lojiq, custom, autopricing or shopify" });
    }
    if (!skus.length) return res.status(400).json({ error: "Which products?" });

    const flags = await storePricingFlags(merchantId);

    if ((mode === "lojiq" || mode === "custom") && !flags.price_sync) {
      return res.status(409).json({ error: "We do not price your shop, so your prices in Shopify stay as they are." });
    }

    if (mode === "autopricing") {
      const refused = await refuseAutopricing(merchantId, skus);
      if (refused) return res.status(refused.status).json({ error: refused.error });
    }

    const forStore = `merchant_record_id=eq.${encodeURIComponent(merchantId)}`;

    for (let i = 0; i < skus.length; i += 200) {
      const chunk = skus.slice(i, i + 200);

      if (mode === "autopricing") {
        await supabaseCall("autoprice_live?on_conflict=merchant_record_id,sku", {
          method: "POST",
          headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
          body: JSON.stringify(chunk.map((sku) => ({ merchant_record_id: merchantId, sku })))
        });
      } else {
        const list = chunk.map((s) => `"${s.replace(/"/g, "")}"`).join(",");
        await supabaseCall(`autoprice_live?${forStore}&sku=in.(${encodeURIComponent(list)})`, {
          method: "DELETE",
          headers: { Prefer: "return=minimal" }
        });
      }
    }

    /*
      Every size of the product: auto for Lojiq pricing and autopricing, own
      for Custom. All sizes, not only the ones carrying our stock now, so a
      size that gets our stock later follows the switch too. Custom prices
      are cleared either way: they are in the shop already.
    */
    if (flags.price_sync && mode !== "shopify") {
      const sizeMode = mode === "custom" ? "own" : "auto";
      const now = new Date().toISOString();

      if (productIds.length) {
        for (let i = 0; i < productIds.length; i += 100) {
          const list = productIds.slice(i, i + 100).map((id) => `"${id}"`).join(",");
          await supabaseCall(`store_listings?${forStore}&shopify_product_id=in.(${encodeURIComponent(list)})`, {
            method: "PATCH",
            headers: { Prefer: "return=minimal" },
            body: JSON.stringify({ price_mode: sizeMode, custom_price: null, price_set_at: now, updated_at: now })
          });
        }
      } else {
        for (const sku of skus) {
          await supabaseRpc("store_shelf_set_price", { p_merchant: merchantId, p_sku: sku, p_id: null, p_mode: sizeMode, p_price: null });
        }
      }
    }

    res.json({ ok: true, mode, products: skus.length });
  } catch (err) {
    console.error("Failed to set a price mode:", err);
    res.status(500).json({ error: "Could not change the pricing", details: err.message });
  }
});

/*
 * Add products: our stock (view=stock) or the trend list (view=trending),
 * filtered, sorted and grouped per model in catalogueAdd.js.
 */
const catalogueStock = createStockCache(() => supabaseRpc("catalogue_stock_summary", {}));
const networkScores = cachedRead(async () =>
  new Map((await readAllRows("storefront_scores?select=sku,score&order=sku.asc")).map((row) => [normSku(row.sku), Number(row.score) || 0])));

async function readAllRows(path) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const page = await supabaseCall(path, { headers: { Range: `${from}-${from + 999}` } });
    rows.push(...(page || []));
    if (!page || page.length < 1000) return rows;
  }
}

async function merchantFieldsFor(merchantId) {
  const record = await airtable(AIRTABLE_MERCHANTS_TABLE).find(merchantId).catch(() => null);
  return record?.fields || {};
}

/*
 * The store's Merchants fields with its own margins from the Pricing tab on
 * them, when it saved those for its Lojiq Stock: the selling prices shown
 * here are then the ones the consignment push will set (sellingPriceFor).
 */
async function pricingFieldsFor(merchantId) {
  const [fields, row] = await Promise.all([merchantFieldsFor(merchantId), storeMarginsRow(merchantId)]);
  const margins = row?.lojiq_stock === true ? readStoreMargins(row.margin_bands) : [];

  return margins.length ? { ...fields, [STORE_MARGINS]: margins } : fields;
}

/*
 * Add products > All products: any product, by style code or name, also one
 * we hold nothing of and that is not trending (Dario, 07-12-2026), so a store
 * can do everything from the catalogue. Added, it gets a "We source it" page
 * like a trending product without stock (consignmentRun names it from the
 * trend list or StockX, prices it from the market).
 *
 * Names come from every Lojiq shop's catalogue and the trend lists; a style
 * code nobody carries yet is offered as itself. The "from" prices are an
 * estimate from the market prices we keep, never from Dewu.
 */
const MARKET_SEARCH_MIN = 3;

async function marketSearch(merchantId, q) {
  const id = encodeURIComponent(merchantId);
  const search = asText(q.search).trim();
  const words = search.replace(/[^\p{L}\p{N} \-\/]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 5);

  if (search.length < MARKET_SEARCH_MIN || !words.length) {
    return { ok: true, view: "market", needs_search: true, total: 0, listed: 0, brands: [], models: [], items: [] };
  }

  const like = (w) => `*${encodeURIComponent(w)}*`;
  const code = catalogueSku(search.replace(/\s+/g, "-"));
  const nameFilter = words.map((w) => `name.ilike.${like(w)}`).join(",");
  const filter = `or=(sku.ilike.${like(code)},and(${nameFilter}))`;

  const [stock, fields, carried, choices, network, trends] = await Promise.all([
    catalogueStock(),
    pricingFieldsFor(merchantId),
    readAllRows(`store_catalogue_products?select=sku&merchant_record_id=eq.${id}&order=sku.asc`),
    readAllRows(`store_catalogue_choices?select=sku,choice,status&merchant_record_id=eq.${id}&order=sku.asc`),
    supabaseCall(`store_catalogue_products?select=sku,name,brand,picture_url&${filter}&order=sku.asc&limit=600`).catch(() => []),
    supabaseCall(`store_trend_suggestions?select=sku,name,brand,model,picture_url&${filter}&order=sku.asc&limit=200`).catch(() => [])
  ]);

  const have = new Set(carried.map((row) => normSku(row.sku)));
  const choiceOf = new Map(choices.map((row) => [normSku(row.sku), row]));
  const bySku = new Map(stock.map((p) => [p.sku, p]));
  const found = new Map();

  // Our own stock first: it has real prices and sizes.
  const lower = words.map((w) => w.toLowerCase());
  for (const p of stock) {
    const text = (p.sku + " " + p.name + " " + p.model + " " + p.brand).toLowerCase();
    if (p.sku.includes(code) || lower.every((w) => text.includes(w))) found.set(p.sku, summarise(p, fields));
  }

  for (const row of [...(trends || []), ...(network || [])]) {
    const sku = normSku(row.sku);
    if (!sku || found.has(sku)) continue;
    // Only a name that is more than the code itself names it.
    const name = asText(row.name).trim();
    found.set(sku, {
      sku,
      name: name || sku,
      brand: asText(row.brand),
      model: asText(row.model) || modelFor(name) || "",
      category: categoryOf(name, []),
      picture: asText(row.picture_url),
      sizes_48h: 0, sizes_slow: 0, pairs: 0,
      lojiq_from: null, selling_from: null,
      estimate: true, is_new: false, first_seen: null
    });
  }

  // A style code nobody carries yet: offered as itself.
  const looksLikeCode = /\d/.test(code) && code.length >= 5 && !/\s/.test(search.trim());
  if (looksLikeCode && !found.has(code)) {
    found.set(code, {
      sku: code, name: code, brand: "", model: "", category: "shoes", picture: "",
      sizes_48h: 0, sizes_slow: 0, pairs: 0, lojiq_from: null, selling_from: null,
      estimate: true, unknown: true, is_new: false, first_seen: null
    });
  }

  const items = [...found.values()]
    .filter((item) => !have.has(item.sku))
    // Exact code first, then what we hold, then by name.
    .sort((a, b) => (b.sku === code) - (a.sku === code) || (b.pairs > 0) - (a.pairs > 0) || a.name.localeCompare(b.name));

  const limit = Math.min(Math.max(Number(q.limit) || 60, 1), 100);
  const offset = Math.max(Number(q.offset) || 0, 0);
  const page = items.slice(offset, offset + limit);

  // An estimate for the ones we hold nothing of: the cheapest market cost we keep (no Dewu).
  const open = page.filter((item) => item.estimate).map((item) => item.sku);
  if (open.length) {
    const list = open.map((s) => `"${s.replace(/"/g, "")}"`).join(",");
    const rows = await readAllRows(
      `market_prices?select=sku,source,cost&sku=in.(${encodeURIComponent(list)})&source=in.(stockx_pro,stockx_api,goat)&cost=gt.0&order=sku.asc,size.asc,source.asc`
    ).catch(() => []);
    const cheapest = new Map();
    for (const r of rows) {
      const sku = normSku(r.sku);
      const cost = Number(r.cost) * (String(r.source).startsWith("stockx") ? 1.21 : 1);
      if (!cheapest.has(sku) || cost < cheapest.get(sku)) cheapest.set(sku, Math.round(cost * 100) / 100);
    }
    for (const item of page) {
      const cost = cheapest.get(item.sku);
      if (!item.estimate || !cost) continue;
      item.lojiq_from = cost;
      item.selling_from = sellingPriceFor({ buyingPrice: cost, vatType: "MARGIN", merchantFields: fields });
    }
  }

  const decorated = page.map((item) => {
    const choice = choiceOf.get(item.sku);
    return { ...item, rank: null, score: 0, choice: choice?.choice || null, choice_status: choice?.status || null, in_stock: bySku.has(item.sku) };
  });

  return { ok: true, view: "market", total: items.length, listed: items.length, brands: [], models: [], items: decorated };
}

app.get("/api/catalogue/add", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const id = encodeURIComponent(merchantId);
    const trending = asText(req.query.view) === "trending";
    const market = asText(req.query.view) === "market";

    if (market) return res.json(await marketSearch(merchantId, req.query));

    const [stock, scores, fields, carried, choices, trends] = await Promise.all([
      catalogueStock(),
      networkScores(),
      pricingFieldsFor(merchantId),
      readAllRows(`store_catalogue_products?select=sku&merchant_record_id=eq.${id}&order=sku.asc`),
      readAllRows(`store_catalogue_choices?select=sku,choice,status&merchant_record_id=eq.${id}&order=sku.asc`),
      readAllRows(`store_trend_suggestions?select=sku,name,brand,model,score,market_price,picture_url&merchant_record_id=eq.${id}&dismissed_at=is.null&order=score.desc,sku.asc`)
    ]);

    const have = new Set(carried.map((row) => normSku(row.sku)));
    const choiceOf = new Map(choices.map((row) => [normSku(row.sku), row]));
    const suggestionOf = new Map(trends.map((row) => [normSku(row.sku), row]));
    const bySku = new Map(stock.map((p) => [p.sku, p]));

    const decorate = (item, sku, rank = null) => {
      const choice = choiceOf.get(sku);
      return {
        ...item,
        rank,
        score: scores.get(sku) || Number(suggestionOf.get(sku)?.score) || 0,
        choice: choice?.choice || null,
        choice_status: choice?.status || null
      };
    };

    let items;

    if (trending) {
      items = trendingSkus({ scores, suggestions: trends, have })
        .map((sku, i) => {
          const held = bySku.get(sku);
          if (held) return decorate(summarise(held, fields), sku, i + 1);

          // Not in our stock: only the store's own trend list knows its name and market price.
          const row = suggestionOf.get(sku);
          if (!row) return null;

          const market = Number(row.market_price) > 0 ? Number(row.market_price) : null;
          return decorate({
            sku,
            name: asText(row.name) || sku,
            brand: asText(row.brand),
            model: asText(row.model) || modelFor(row.name) || "",
            category: categoryOf(row.name, []),
            picture: asText(row.picture_url),
            sizes_48h: 0,
            sizes_slow: 0,
            pairs: 0,
            lojiq_from: market,
            selling_from: market === null ? null : sellingPriceFor({ buyingPrice: market, vatType: "MARGIN", merchantFields: fields }),
            estimate: true,
            is_new: false,
            first_seen: null
          }, sku, i + 1);
        })
        .filter(Boolean)
        .map((item, i) => ({ ...item, rank: i + 1 }));
    } else {
      items = stock.filter((p) => !have.has(p.sku)).map((p) => decorate(summarise(p, fields), p.sku));
    }

    const category = asText(req.query.category);

    const answer = query(items, {
      search: asText(req.query.search),
      brand: asText(req.query.brand),
      model: asText(req.query.model),
      category: ["shoes", "clothing"].includes(category) ? category : "",
      fast: asText(req.query.fast) === "1",
      fresh: asText(req.query.new) === "1",
      minSizes: Number(req.query.min_sizes) || 0,
      sort: trending ? "popular" : asText(req.query.sort) || "popular",
      group: !trending,
      expand: req.query.expand,
      ...{ limit: req.query.limit, offset: req.query.offset }
    });

    /*
      Whether the push can make a page from stock that takes 3-5 days: only
      for a store with a Partner location to put it on (consignmentRun
      slowOnlyAdds). Everywhere else such a product waits for a 48h pair.
    */
    const slowPages = Boolean(String(fields?.["Shopify Partner Location ID"] ?? "").trim());

    res.json({ ok: true, view: trending ? "trending" : "stock", slow_pages: slowPages, ...answer });
  } catch (err) {
    console.error("Failed to read what can be added:", err);
    res.status(500).json({ error: "Could not read our stock", details: err.message });
  }
});

/*
 * Does the store sell its own products when they are out of stock? The
 * default of the "Sell without stock" switch on Add products.
 *
 * Shopify keeps that per variant, so the newest hundred variants without a
 * level on our location are read and the majority decides - the same rule
 * the push uses (shopify-active-product-sync storeState.js). Kept for half
 * an hour per store; null when it cannot be read.
 */
const shopPolicyCache = new Map();

/* One read of the store's Shopify Admin API; null when it cannot be read. */
async function shopifyRead(fields, query, variables) {
  const domain = asText(fields["Shopify Store URL"]).replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  const token = asText(fields["Shopify Token"]);
  if (!domain || !token) return null;

  const response = await fetch(`https://${domain}/admin/api/2026-01/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables })
  }).catch(() => null);
  const body = await response?.json().catch(() => null);
  return body?.data || null;
}

async function shopSellsWithoutStock(merchantId) {
  const hit = shopPolicyCache.get(merchantId);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.value;

  const fields = await merchantFieldsFor(merchantId);
  const location = asText(fields["Shopify Location ID"]);
  let value = null;

  if (location) {
    const ours = location.startsWith("gid://") ? location : `gid://shopify/Location/${location}`;
    const data = await shopifyRead(fields,
      `query($ours: ID!) { productVariants(first: 100, sortKey: ID, reverse: true) { nodes { inventoryPolicy inventoryItem { tracked ours: inventoryLevel(locationId: $ours) { id } } } } }`,
      { ours });
    const own = (data?.productVariants?.nodes || []).filter((v) => !v.inventoryItem?.ours);

    if (own.length) {
      const sells = own.filter((v) => v.inventoryPolicy === "CONTINUE" || v.inventoryItem?.tracked === false).length;
      value = sells * 2 > own.length;
    }
  }

  shopPolicyCache.set(merchantId, { value, at: Date.now() });
  return value;
}

app.get("/api/catalogue/shop-policy", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    res.json({ ok: true, sells_without_stock: await shopSellsWithoutStock(merchantId) });
  } catch (err) {
    res.json({ ok: true, sells_without_stock: null });
  }
});

/* Every size of a product, with both prices, for the side panel (catalogueSizes.js). */
app.get("/api/catalogue/add/sizes", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const sku = catalogueSku(req.query.sku);
    if (!sku) return res.status(400).json({ error: "Which product?" });

    const code = `"${sku.replace(/"/g, "")}"`;
    const [stock, fields, margins, products, prices] = await Promise.all([
      catalogueStock(),
      pricingFieldsFor(merchantId),
      storeMarginsRow(merchantId),
      supabaseCall(`market_products?select=stockx_sizes&sku=in.(${encodeURIComponent(code)})`).catch(() => []),
      readAllRows(`market_prices?select=size,source,cost,observed_at&sku=in.(${encodeURIComponent(code)})&order=size.asc,source.asc`).catch(() => [])
    ]);
    const product = stock.find((p) => p.sku === sku);

    const held = (product?.sizes || []).map((size) => {
      const { lojiq, selling } = sizePrices(size, fields);
      return {
        size: size.size,
        pairs: (size.fast?.pairs || 0) + (size.slow?.pairs || 0),
        delivery: size.fast ? "48h" : "3-5 days",
        lojiq_price: lojiq,
        selling_price: selling
      };
    });
    const listed = Array.isArray(products?.[0]?.stockx_sizes) ? products[0].stockx_sizes.map((s) => s?.eu).filter(Boolean) : [];

    res.json({
      ok: true,
      sku,
      sizes: allSizes({ held, marketSizes: listed, prices, merchantFields: fields, bands: pageBands(fields, margins?.margin_bands) })
    });
  } catch (err) {
    console.error("Failed to read a product's sizes:", err);
    res.status(500).json({ error: "Could not read the sizes", details: err.message });
  }
});

/*
 * Add many products at once. The same choice as /api/catalogue/choose with
 * "add", written in one go; the consignment push carries it out.
 */
/*
 * Draft products back to active in the store's Shopify, from My products
 * (Dario, 10-12-2026: a store should not need Shopify to switch its drafts
 * on). Only the status changes: a product we put on draft with "Set to draft"
 * stays without Lojiq Stock until the store undoes that itself.
 */
/*
 * A store's own stock location ("Shopify Own Stock Location ID" in Merchants,
 * filled in by us at onboarding). Only stores that keep their real pairs on a
 * location of their own have it; autopricing then leaves a size alone while
 * the store holds a pair there (livePriceWriter.js in the sync).
 */
const OWN_LEVEL = `inventoryItem { inventoryLevel(locationId: $location) { quantities(names: ["available"]) { quantity } } }`;
const ownStockLocationOf = (fields) => asText(fields?.["Shopify Own Stock Location ID"]).trim().replace(/^gid:\/\/shopify\/Location\//, "");
const ownLevel = (variant) => Math.max(0, Number(variant?.inventoryItem?.inventoryLevel?.quantities?.[0]?.quantity) || 0);

/*
 * One size's price on an autopricing product, typed in the side panel and
 * written to Shopify straight away. Allowed when the size is off Auto (the
 * store's own price, always) or when the store holds a pair of it on its own
 * location: Auto stays on, and autopricing takes the size back once that pair
 * is sold. Anything else is refused, so a price is never changed by accident
 * on a size autopricing runs (Dario, 14-12-2026).
 */
app.post("/api/catalogue/size-price", express.json({ limit: "5kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const id = Number(req.body?.id);
    const price = Math.round(Number(req.body?.price) * 100) / 100;

    if (!Number.isFinite(id)) return res.status(400).json({ error: "Which size?" });
    if (!(price > 0) || price > 100000) return res.status(400).json({ error: "What should this size cost?" });

    const [row] = await supabaseCall(
      `store_listings?select=id,shopify_product_id,shopify_variant_id,price_mode&merchant_record_id=eq.${encodeURIComponent(merchantId)}&id=eq.${id}`
    ) || [];

    if (!row?.shopify_variant_id) return res.status(404).json({ error: "That size is not in your shop." });

    const fields = await merchantFieldsFor(merchantId);
    const variant = `gid://shopify/ProductVariant/${row.shopify_variant_id}`;

    if (asText(row.price_mode) !== "own") {
      const location = ownStockLocationOf(fields);
      const data = location
        ? await shopifyRead(fields, `query($id: ID!, $location: ID!) { productVariant(id: $id) { ${OWN_LEVEL} } }`,
          { id: variant, location: `gid://shopify/Location/${location}` })
        : null;

      if (!(ownLevel(data?.productVariant) > 0)) {
        return res.status(409).json({ error: "Autopricing sets this size. Switch Auto off for it first to give it your own price." });
      }
    }

    const data = await shopifyRead(fields,
      `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $productId, variants: $variants) { productVariants { id price } userErrors { message } } }`,
      { productId: `gid://shopify/Product/${row.shopify_product_id}`, variants: [{ id: variant, price: price.toFixed(2) }] });
    const problem = data?.productVariantsBulkUpdate?.userErrors?.[0]?.message;

    if (problem || !data?.productVariantsBulkUpdate?.productVariants?.length) {
      return res.status(502).json({ error: problem || "Shopify did not accept the price." });
    }

    await supabaseCall(`store_listings?id=eq.${id}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ store_price: price, updated_at: new Date().toISOString() })
    }).catch(() => null);

    res.json({ ok: true, price });
  } catch (err) {
    console.error("Failed to set a size price:", err);
    res.status(500).json({ error: "Could not save the price", details: err.message });
  }
});

app.post("/api/catalogue/activate", express.json({ limit: "20kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const ids = [...new Set((Array.isArray(req.body?.product_ids) ? req.body.product_ids : []).map(asText).filter((id) => /^\d+$/.test(id)))];

    if (!ids.length) return res.status(400).json({ error: "Which products?" });
    if (ids.length > 100) return res.status(400).json({ error: "At most 100 products at a time." });

    const forStore = `merchant_record_id=eq.${encodeURIComponent(merchantId)}`;
    const list = encodeURIComponent(ids.map((id) => `"${id}"`).join(","));
    const known = await supabaseCall(`store_catalogue_products?select=shopify_product_id&${forStore}&shopify_product_id=in.(${list})`);
    const mine = ids.filter((id) => (known || []).some((r) => asText(r.shopify_product_id) === id));

    if (!mine.length) return res.status(404).json({ error: "These products are not in your catalogue." });

    const fields = await merchantFieldsFor(merchantId);
    const done = [];
    const failed = [];

    for (const id of mine) {
      const data = await shopifyRead(fields,
        `mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id status } userErrors { message } } }`,
        { product: { id: `gid://shopify/Product/${id}`, status: "ACTIVE" } });
      const result = data?.productUpdate;

      if (result?.product?.status === "ACTIVE") done.push(id);
      else failed.push({ id, error: result?.userErrors?.[0]?.message || "Shopify did not accept it" });
    }

    if (done.length) {
      const doneList = encodeURIComponent(done.map((id) => `"${id}"`).join(","));
      await supabaseCall(`store_catalogue_products?${forStore}&shopify_product_id=in.(${doneList})`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "active", updated_at: new Date().toISOString() })
      });
      catalogueCache.delete(merchantId);
    }

    res.status(done.length ? 200 : 502).json({ ok: done.length > 0, activated: done, failed, error: done.length ? undefined : failed[0]?.error });
  } catch (err) {
    console.error("Failed to activate products:", err);
    res.status(500).json({ error: "Could not set the products active", details: err.message });
  }
});

app.post("/api/catalogue/choose-many", express.json({ limit: "100kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const photos = asText(req.body?.photos).toLowerCase();
    const skus = [...new Set((Array.isArray(req.body?.skus) ? req.body.skus : []).map(catalogueSku).filter(Boolean))];

    if (!skus.length) return res.status(400).json({ error: "Select at least one product." });
    if (skus.length > 500) return res.status(400).json({ error: "At most 500 products at a time." });
    if (!["lojiq", "own"].includes(photos)) return res.status(400).json({ error: "Our photos or your own?" });

    /*
      Sizes we hold no pair of: orderable (we source them), sold out, or
      like the store's own products (null; the push reads those).
    */
    const withoutStock = asText(req.body?.sell_without_stock).toLowerCase();
    const sellWithoutStock = withoutStock === "yes" ? true : withoutStock === "no" ? false : null;

    const now = new Date().toISOString();

    await supabaseCall("store_catalogue_choices?on_conflict=merchant_record_id,sku", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(skus.map((sku) => ({
        merchant_record_id: merchantId,
        sku,
        choice: "add",
        photos,
        sell_without_stock: sellWithoutStock,
        status: "pending",
        error: null,
        decided_at: now,
        done_at: null
      })))
    });

    res.json({ ok: true, added: skus.length, photos });
  } catch (err) {
    console.error("Failed to save the selection:", err);
    res.status(500).json({ error: "Could not save that", details: err.message });
  }
});

/*
 * Trending styles that are not on the store's shelf yet (shelfSuggested.js),
 * rebuilt every Monday by the trends job in shopify-active-product-sync.
 */
app.get("/api/catalogue/suggested", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const readAll = async (path) => {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const page = await supabaseCall(path, { headers: { Range: `${from}-${from + 999}` } });
        rows.push(...(page || []));
        if (!page || page.length < 1000) return rows;
      }
    };

    const id = encodeURIComponent(merchantId);
    const [suggestions, choices] = await Promise.all([
      readAll(`store_trend_suggestions?select=*&merchant_record_id=eq.${id}&order=score.desc,sku.asc`),
      readAll(`store_catalogue_choices?select=sku,choice,status&merchant_record_id=eq.${id}&order=sku.asc`)
    ]);

    const all = suggestedItems(suggestions, choices, asText(req.query.search).trim(), { dismissed: asText(req.query.dismissed) === "1" });
    const { p_limit: limit, p_offset: offset } = pageArgs(req);

    res.json({
      ok: true,
      total: all.length,
      suggested_at: suggestions.find((s) => !s.dismissed_at)?.suggested_at || suggestions[0]?.suggested_at || null,
      items: all.slice(offset, offset + limit)
    });
  } catch (err) {
    console.error("Failed to read the suggestions:", err);
    res.status(500).json({ error: "Could not read the suggestions", details: err.message });
  }
});

/*
 * "Not for us": the weekly list leaves this style out from now on, and Trend
 * Auto Add? never adds it. undo puts it back on the list.
 */
app.post("/api/catalogue/suggested/dismiss", express.json({ limit: "10kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const sku = catalogueSku(req.body?.sku);
    const undo = req.body?.undo === true;

    if (!sku) return res.status(400).json({ error: "Which style?" });

    const where = `store_trend_suggestions?merchant_record_id=eq.${encodeURIComponent(merchantId)}&sku=eq.${encodeURIComponent(sku)}`;

    /*
      The score of this moment goes with it: the weekly job lists the style
      again once its score is 10 or more above this one.
    */
    const [row] = undo ? [] : (await supabaseCall(`${where}&select=score`)) || [];

    const changed = await supabaseCall(where, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(undo
        ? { dismissed_at: null, dismissed_reason: null, dismissed_score: null }
        : { dismissed_at: new Date().toISOString(), dismissed_reason: "store", dismissed_score: row?.score ?? null, returned_from_score: null })
    });

    if (!changed?.length) return res.status(404).json({ error: "That is not on your suggestions." });

    res.json({ ok: true, sku, dismissed: !undo });
  } catch (err) {
    console.error("Failed to dismiss a suggestion:", err);
    res.status(500).json({ error: "Could not save that", details: err.message });
  }
});

/*
 * One product of the store's, opened: its sizes with the store's own price,
 * how it is priced, and which of them we hold in consignment.
 */
app.get("/api/catalogue/product", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const productId = asText(req.query.product_id).trim();

    if (!/^\d+$/.test(productId)) return res.status(400).json({ error: "product_id is required" });

    const rows = await supabaseCall(
      "store_listings?select=id,size,sku,status,store_price,shopify_price,custom_price,price_mode,shopify_variant_id" +
        `&merchant_record_id=eq.${encodeURIComponent(merchantId)}` +
        `&shopify_product_id=eq.${encodeURIComponent(productId)}`
    );

    const sku = catalogueSku(rows?.[0]?.sku);

    const stock = sku
      ? await supabaseCall(
          "consignment_stock_levels?select=size,stock_level,sku" +
            `&sku=ilike.${encodeURIComponent(sku)}&stock_level=gt.0`
        ).catch(() => [])
      : [];

    const held = new Map(
      (stock || [])
        .filter((row) => catalogueSku(row.sku) === sku)
        .map((row) => [asText(row.size).trim(), Number(row.stock_level) || 0])
    );

    /*
      What the store pays us per size, from the same stock copy and code as
      Add products. And the variant titles from Shopify: a store with two
      variants per size (UNION: Express and Standard) would otherwise see
      every size twice without knowing which is which.
    */
    const active = (rows || []).filter((row) => row.status === "active");
    const sizeCount = new Map();
    for (const row of active) sizeCount.set(asText(row.size).trim(), (sizeCount.get(asText(row.size).trim()) || 0) + 1);
    const doubled = [...sizeCount.values()].some((n) => n > 1);

    const [fields, ourStock, autoprices] = await Promise.all([
      pricingFieldsFor(merchantId),
      catalogueStock().catch(() => []),
      sku ? autopricingPricesFor(merchantId, [sku]).catch(() => null) : null
    ]);
    const autoOf = autoprices?.get(sku) || null;
    const product = sku ? ourStock.find((p) => p.sku === sku) : null;
    const lojiqOf = new Map((product?.sizes || []).map((s) => [s.size, sizePrices(s, fields).lojiq]));
    const deliveryOf = new Map((product?.sizes || []).map((s) => [s.size, s.fast ? "48h" : "3-5 days"]));

    /*
      The live price and whether it can be bought, from Shopify itself:
      store_listings is refreshed once a day at best, and a panel showing
      last week's price is worse than none. Read from this server only.
    */
    const live = new Map();
    // A store keeping real stock on a location of its own: how many pairs of each size it holds there.
    const ownLocation = ownStockLocationOf(fields);
    const data = await shopifyRead(fields,
      ownLocation
        ? `query($id: ID!, $location: ID!) { product(id: $id) { variants(first: 250) { nodes { legacyResourceId title price availableForSale ${OWN_LEVEL} } } } }`
        : `query($id: ID!) { product(id: $id) { variants(first: 250) { nodes { legacyResourceId title price availableForSale } } } }`,
      ownLocation
        ? { id: `gid://shopify/Product/${productId}`, location: `gid://shopify/Location/${ownLocation}` }
        : { id: `gid://shopify/Product/${productId}` });
    for (const v of data?.product?.variants?.nodes || []) live.set(asText(v.legacyResourceId), v);

    res.json({
      ok: true,
      sku,
      sizes: active
        .map((row) => ({
          id: row.id,
          size: asText(row.size),
          label: (doubled && asText(live.get(asText(row.shopify_variant_id))?.title)) || asText(row.size),
          available: live.has(asText(row.shopify_variant_id)) ? live.get(asText(row.shopify_variant_id)).availableForSale === true : null,
          lojiq_price: lojiqOf.get(asText(row.size).trim()) ?? null,
          delivery: deliveryOf.get(asText(row.size).trim()) || null,
          // Shopify's price now when it could be read, else the last one we saw.
          store_price: Number(live.get(asText(row.shopify_variant_id))?.price) > 0
            ? Number(live.get(asText(row.shopify_variant_id)).price)
            : row.store_price === null ? null : Number(row.store_price),
          our_price: row.shopify_price === null ? null : Number(row.shopify_price),
          custom_price: row.custom_price === null ? null : Number(row.custom_price),
          mode: asText(row.price_mode) || "auto",
          our_stock: held.get(asText(row.size).trim()) || 0,
          // Pairs on the store's own location; undefined when it keeps none there.
          own_stock: ownLocation ? ownLevel(live.get(asText(row.shopify_variant_id))) : undefined,
          // What autopricing sets for this size; undefined when the store has no autopricing.
          autopricing: autoOf ? autoOf.get(normalizeSize(row.size)) ?? null : autoprices ? null : undefined
        }))
    });
  } catch (err) {
    console.error("Failed to read a catalogue product:", err);
    res.status(500).json({ error: "Could not read this product", details: err.message });
  }
});

/*
 * What the store wants done with a style:
 *
 *   add          create it in their Shopify (photos: "lojiq" or "own")
 *   unlinked     keep their product, put none of our stock on it
 *   deactivated  put none of our stock on it and set it to draft in Shopify
 *   none         undo - back to the default
 *
 * Only recorded here. The consignment push carries it out on its next pass
 * and marks it done, so a choice never touches Shopify from a browser.
 */
app.post("/api/catalogue/choose", express.json({ limit: "10kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const sku = catalogueSku(req.body?.sku);
    const choice = asText(req.body?.choice).toLowerCase();
    const photos = asText(req.body?.photos).toLowerCase();

    if (!sku) return res.status(400).json({ error: "Which style?" });

    if (!["add", "unlinked", "deactivated", "none"].includes(choice)) {
      return res.status(400).json({ error: "choice is add, unlinked, deactivated or none" });
    }

    const key = `merchant_record_id=eq.${encodeURIComponent(merchantId)}&sku=eq.${encodeURIComponent(sku)}`;

    if (choice === "none") {
      await supabaseCall(`store_catalogue_choices?${key}`, { method: "DELETE" });
      return res.json({ ok: true, sku, choice: null });
    }

    if (choice === "add" && !["lojiq", "own"].includes(photos)) {
      return res.status(400).json({ error: "Our photos or your own?" });
    }

    await supabaseCall("store_catalogue_choices?on_conflict=merchant_record_id,sku", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({
        merchant_record_id: merchantId,
        sku,
        choice,
        photos: choice === "add" ? photos : null,
        status: "pending",
        error: null,
        decided_at: new Date().toISOString(),
        done_at: null
      })
    });

    res.json({ ok: true, sku, choice, photos: choice === "add" ? photos : null, status: "pending" });
  } catch (err) {
    console.error("Failed to save a catalogue choice:", err);
    res.status(500).json({ error: "Could not save that", details: err.message });
  }
});

/* ------------------------------------------------------------------ *
 * Pricing (Product Catalog > Pricing)
 *
 * One set of margins per store (Dario, 06-12-2026), in autoprice_settings:
 * what it adds on top of the Lojiq price, per band of that price. Saved here,
 * lojiq_stock goes on and the consignment push prices our pairs in this shop
 * with them; autopricing always uses them. Until a store saves, it is priced
 * on its agreement (the Firm Range in Merchants), and the tab shows that
 * agreement turned into bands (startBands) as its starting point.
 *
 * On a Firm Range store saving also moves the order limits in Merchants
 * (marginSync.js). A store may set a second margin per band for Lojiq Stock
 * (`stock`), at least its margin on market prices: our consignors would get a
 * lower offer instead of a confirmation otherwise.
 *
 * Autopricing: free for FREE_AUTOPRICING products for every store we can
 * reach in Shopify (a token, orders through the API or both - not a store
 * that only orders by hand). Autopricing? in Merchants is the subscription:
 * every product, no limit. We tick it; the store cannot.
 * ------------------------------------------------------------------ */

// KEEP IN STEP with FREE_AUTOPRICING in shopify-active-product-sync autopriceRun.js.
const FREE_AUTOPRICING = 10;

/*
 * The plans offered to a store without the subscription: the whole catalogue,
 * priced by how often we update it (Dario, 29-12-2026). Empty shows the offer
 * without prices. The names are the options of Merchants "Autopricing Plan",
 * which shopify-active-product-sync (autopricePlan.js) updates a store by.
 *
 * Up to PLAN_PRODUCTS active products; a bigger store gets a price on request,
 * since what a store costs us is the products we read.
 */
const AUTOPRICING_PLANS = [
  { name: "Weekly", times: 1, price: 79 },
  { name: "Advanced", times: 3, price: 179, badge: "Most Popular" },
  { name: "Pro", times: 7, price: 289, badge: "Best Price", featured: true }
];
const PLAN_PRODUCTS = 10000;

// Whether the store sells more products than the plan prices cover.
async function overPlanProducts(merchantId) {
  const rows = await supabaseCall(
    `store_catalogue_products?select=sku&status=eq.active&merchant_record_id=eq.${encodeURIComponent(merchantId)}` +
      `&order=shopify_product_id.asc&offset=${PLAN_PRODUCTS}&limit=1`
  ).catch(() => []);

  return Boolean(rows?.length);
}

function autopricingAccess(fields = {}) {
  const connected = Boolean(asText(fields["Shopify Store URL"]).trim() && asText(fields["Shopify Token"]).trim());
  const intake = asText(fields["Order Intake"]).trim().toLowerCase();

  return {
    connected,
    subscribed: Boolean(fields["Autopricing?"]),
    free: connected && intake !== "manual"
  };
}

// The store's margins row, or null. lojiq_stock is read when the column is there.
async function storeMarginsRow(merchantId) {
  const forStore = `merchant_record_id=eq.${encodeURIComponent(merchantId)}`;
  const rows = await supabaseCall(`autoprice_settings?select=margin_bands,lojiq_stock,updated_at&${forStore}`)
    .catch(() => supabaseCall(`autoprice_settings?select=margin_bands,updated_at&${forStore}`))
    .catch(() => null);

  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

/*
 * A store that turns on autopricing without a margins row gets one, from its
 * agreement, so the next run can price it. Not saved as its own (lojiq_stock
 * stays off): its Lojiq Stock keeps the agreement until it saves margins.
 */
async function ensureMarginsRow(merchantId, fields) {
  if (await storeMarginsRow(merchantId)) return true;

  const bands = startBands(fields);
  if (!bands.length) return false;

  await supabaseCall("autoprice_settings?on_conflict=merchant_record_id", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
    body: JSON.stringify({ merchant_record_id: merchantId, margin_bands: bands })
  });

  return true;
}

async function liveAutopricing(merchantId) {
  const rows = await supabaseCall(
    `autoprice_live?select=sku&merchant_record_id=eq.${encodeURIComponent(merchantId)}&order=sku.asc&limit=1000`
  ).catch(() => []);

  return new Set((rows || []).map((r) => catalogueSku(r.sku)).filter(Boolean));
}

/*
 * Why these products cannot go on autopricing, or null when they can. Without
 * the subscription, at most FREE_AUTOPRICING products in all.
 */
async function refuseAutopricing(merchantId, skus) {
  const fields = await merchantFieldsFor(merchantId);
  const access = autopricingAccess(fields);

  if (!access.subscribed && !access.free) {
    return { status: 403, error: "Autopricing needs your Shopify connected to Lojiq." };
  }

  if (!(await ensureMarginsRow(merchantId, fields).catch(() => false))) {
    return { status: 409, error: "Set your margins in the Pricing tab first." };
  }

  if (access.subscribed) return null;

  const live = await liveAutopricing(merchantId);
  const adding = [...new Set(skus.map(catalogueSku))].filter((sku) => sku && !live.has(sku));

  if (live.size + adding.length > FREE_AUTOPRICING) {
    const left = Math.max(FREE_AUTOPRICING - live.size, 0);

    return {
      status: 409,
      error: `Autopricing is free for ${FREE_AUTOPRICING} products and ${live.size} are on it` +
        (left ? `, so ${left} more can go on.` : ".") +
        " For more, see the Pricing tab."
    };
  }

  return null;
}

function agreementBands(fields) {
  return startBands(fields).map((b) => ({ from: b.from, margin: b.margin }));
}

app.get("/api/pricing", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const fields = await merchantFieldsFor(merchantId);
    const access = autopricingAccess(fields);

    if (!access.connected) return res.json({ ok: true, connected: false });

    const [row, live, planOnRequest] = await Promise.all([
      storeMarginsRow(merchantId),
      liveAutopricing(merchantId),
      access.subscribed ? false : overPlanProducts(merchantId)
    ]);
    const agreement = agreementBands(fields);
    const saved = row?.lojiq_stock === true;
    const own = cleanBands(row?.margin_bands);

    res.json({
      ok: true,
      connected: true,
      // Firm Range: the order limits in Merchants follow this table (marginSync.js).
      limits_follow: followsPricing(fields),
      price_sync: Boolean(fields["Price Sync?"]),
      subscribed: access.subscribed,
      free: access.free,
      free_limit: FREE_AUTOPRICING,
      used: live.size,
      // Its own margins when it has a row (saved, or made when autopricing went on), else the agreement.
      bands: own.length ? own : agreement,
      saved,
      agreement,
      price_ending: priceEndingOf(fields),
      plans: AUTOPRICING_PLANS,
      plan_products: PLAN_PRODUCTS,
      plan_on_request: planOnRequest,
      updated_at: row?.updated_at || null
    });
  } catch (err) {
    console.error("Failed to read pricing:", err);
    res.status(500).json({ error: "Could not read your pricing", details: err.message });
  }
});

/*
 * Saves a store's margins, and with them its order limits in Merchants.
 *
 * Merchants first: when that fails nothing has changed, and when the second
 * write fails the old limits go back, so the shop's prices and what we may
 * pay for its orders never part.
 *
 * Saved, the table is what the shop gets: Lojiq price + margin, up to the
 * price ending (Dario, 07-12-2026). The Firm Range rule it replaces comes
 * out EUR 1-3 lower on most pairs - it settles on the lowest price its own
 * check accepts, which rounds the allowance up to EUR 2,50 steps - and the
 * table is meant to be exactly what a store sees in its shop.
 */
async function saveStoreMargins(merchantId, fields, raw) {
  const bands = cleanBands(raw);

  if (!bands.length || bands.length > 40) return { error: "Give between 1 and 40 margin bands." };
  if (bands[0].from !== 0) return { error: "The first band has to start at €0." };
  if (new Set(bands.map((b) => b.from)).size !== bands.length) return { error: "Two bands start at the same amount." };
  if (bands.some((b) => b.margin > 1000 || b.stock > 1000)) return { error: "A margin above €1.000 is not accepted." };
  if (bands.some((b) => b.stock < b.margin)) return { error: "Your margin on Lojiq Stock can't be lower than your margin on market prices." };

  const limits = followsPricing(fields) ? firmRangeFields(bands, fields) : null;

  if (limits) await airtable(AIRTABLE_MERCHANTS_TABLE).update(merchantId, limits);

  try {
    await supabaseCall("autoprice_settings?on_conflict=merchant_record_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ merchant_record_id: merchantId, margin_bands: bands, lojiq_stock: true, updated_at: new Date().toISOString() })
    });
  } catch (err) {
    if (limits) {
      const before = Object.fromEntries(Object.keys(limits).map((name) => [name, fields[name] ?? null]));

      await airtable(AIRTABLE_MERCHANTS_TABLE).update(merchantId, before)
        .catch((undo) => console.error(`Order limits of ${merchantId} could not be put back:`, undo));
    }

    throw err;
  }

  if (limits) console.log(`[pricing] margins of ${merchantId} saved, order limits in Merchants follow`);

  return { bands };
}

/*
 * A price ending moves prices into other Firm Range bands, so the order
 * limits are written with it for a store that saved its own margins.
 */
async function savePriceEnding(merchantId, fields, ending) {
  const row = followsPricing(fields) ? await storeMarginsRow(merchantId) : null;
  const bands = row?.lojiq_stock === true ? cleanBands(row.margin_bands) : [];
  const limits = bands.length
    ? firmRangeFields(bands, { ...fields, "Price Ending": ending })
    : {};

  await airtable(AIRTABLE_MERCHANTS_TABLE).update(merchantId, { ...limits, "Price Ending": ending || null });

  // Tells the sync to reprice now, also on a plan that updates once a week (autopricePlan.js there).
  await supabaseCall(`autoprice_settings?merchant_record_id=eq.${encodeURIComponent(merchantId)}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ updated_at: new Date().toISOString() })
  }).catch((err) => console.error("Could not mark the price ending for repricing:", err.message));
}

app.post("/api/pricing/margins", express.json({ limit: "10kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const fields = await merchantFieldsFor(merchantId);

    if (!autopricingAccess(fields).connected) {
      return res.status(403).json({ error: "Connect your Shopify to Lojiq first." });
    }

    const { bands, error } = await saveStoreMargins(merchantId, fields, req.body?.bands);

    if (error) return res.status(400).json({ error });

    res.json({ ok: true, bands, saved: true });
  } catch (err) {
    console.error("Failed to save margins:", err);
    res.status(500).json({ error: "Could not save your margins", details: err.message });
  }
});

/*
 * The store's price ending (Merchants "Price Ending"). Every price Lojiq sets
 * in this shop follows it, Lojiq Stock and autopricing alike.
 */
app.post("/api/pricing/price-ending", express.json({ limit: "1kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const fields = await merchantFieldsFor(merchantId);

    if (!autopricingAccess(fields).connected) {
      return res.status(403).json({ error: "Connect your Shopify to Lojiq first." });
    }

    const ending = Math.round(Number(req.body?.ending) * 100) / 100;

    if (!Number.isFinite(ending) || priceEndingOf({ "Price Ending": ending }) !== ending) {
      return res.status(400).json({ error: "Choose cents below €1 (like 0.50) or a last digit from 1 to 9." });
    }

    await savePriceEnding(merchantId, fields, ending);

    res.json({ ok: true, price_ending: ending });
  } catch (err) {
    console.error("Failed to save the price ending:", err);
    res.status(500).json({ error: "Could not save your price ending", details: err.message });
  }
});

/* ------------------------------------------------------------------ *
 * Autopricing (Product Catalog > Autopricing)
 *
 * For a store that takes autopricing: Autopricing? ticked in Merchants, which
 * we do - a store cannot switch it on itself. Its margins live in
 * autoprice_settings. The first autopricing run after the tick makes that
 * row, with the store's own Lojiq margins turned into autopricing bands
 * (startBands in shopify-active-product-sync); until then the tab says it is
 * being prepared. Unticked, the row stays (margins kept) and the tab is gone. The store sets its own margins
 * per cost band (the Firm Range in Merchants, the order limit, follows them:
 * marginSync.js), looks at what its prices would become, and puts products
 * live one by one. Only live products get their prices written to Shopify,
 * by the autopricing run in shopify-active-product-sync.
 * ------------------------------------------------------------------ */

/*
 * The Autopricing tab: for a store with the subscription (Autopricing?), and
 * since 09-12-2026 also for one on the free autopricing, as a preview of its
 * whole catalogue (Dario: seeing it is what sells the subscription). The
 * sync prices that preview (autopricePreview.js) once the store has a
 * margins row; opening the tab makes one from its agreement.
 */
async function autopricingSettings(merchantId) {
  const record = await airtable(AIRTABLE_MERCHANTS_TABLE).find(merchantId).catch(() => null);
  const fields = record?.fields || {};
  const access = autopricingAccess(fields);

  if (!access.subscribed && !access.free) return null;

  const forStore = `merchant_record_id=eq.${encodeURIComponent(merchantId)}`;
  const read = () => supabaseCall(`autoprice_settings?select=margin_bands,updated_at&${forStore}`).catch(() => null);
  let rows = await read();

  if (!access.subscribed && !(Array.isArray(rows) && rows[0])) {
    await ensureMarginsRow(merchantId, fields).catch(() => false);
    rows = await read();
  }

  const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
  // A free store's preview exists once the sync has priced something for it.
  const priced = row && !access.subscribed
    ? Boolean((await supabaseCall(`autoprice_listings?select=sku&${forStore}&basis=not.is.null&limit=1`).catch(() => []))?.length)
    : true;

  return {
    ...(row || {}),
    preparing: !row || !priced,
    subscribed: access.subscribed,
    free_limit: FREE_AUTOPRICING,
    merchant_fields: fields
  };
}

const PREPARING = "Autopricing is being set up for your store: your prices appear after the next run, within six hours.";

function cleanBands(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map((b) => {
      const stock = b?.stock === null || b?.stock === undefined || b?.stock === "" ? NaN : Math.round(Number(b.stock) * 100) / 100;

      return {
        from: Math.round(Number(b?.from) * 100) / 100,
        margin: Math.round(Number(b?.margin) * 100) / 100,
        // The store's own margin on Lojiq Stock; absent when it is the same one.
        ...(Number.isFinite(stock) && stock >= 0 ? { stock } : {})
      };
    })
    .filter((b) => Number.isFinite(b.from) && b.from >= 0 && Number.isFinite(b.margin) && b.margin >= 0)
    .sort((a, b) => a.from - b.from);
}

/*
 * The store's price ending from Merchants ("Price Ending"): 0.5 gives
 * 109,50, 0.95 gives 109,95, a digit 1-9 the last digit of a whole price.
 *
 * KEEP IN STEP with priceEnding/upToEnding in shopify-active-product-sync
 * storePricing.js and ownBandPrice in autoprice.js: this is the same rule,
 * used here only to show a margin change before the next run.
 */
function priceEndingOf(fields) {
  const ending = Math.round(Number(fields?.["Price Ending"] || 0) * 100) / 100;

  if (ending > 0 && ending < 1) return ending;
  if (Number.isInteger(ending) && ending >= 1 && ending <= 9) return ending;

  return 0;
}

function upToEnding(value, ending) {
  const cents = (v) => Math.round(v * 100) / 100;

  if (!ending) return Math.ceil(value);
  if (ending >= 1) return Math.ceil((value - ending - 1e-9) / 10) * 10 + ending;

  const below = Math.floor(value) - 1 + ending;

  return cents(below >= value - 1e-9 ? below : below + 1 >= value - 1e-9 ? below + 1 : below + 2);
}

function bandPrice(basis, bands, ending) {
  if (!(basis > 0) || !bands.length) return null;

  const band = [...bands].reverse().find((b) => basis >= b.from) || bands[0];

  return upToEnding(basis + band.margin, ending);
}

/*
 * What autopricing sets per size of these style codes, for My products: the
 * same sum as the preview (bandPrice on the basis the sync read), so the list,
 * the side panel and the run agree. Map sku -> Map(size -> price or null).
 * null when the store has no autopricing, or it is still being set up.
 */
async function autopricingPricesFor(merchantId, skus) {
  const settings = await autopricingSettings(merchantId);
  if (!settings || settings.preparing || !skus.length) return null;

  const bands = cleanBands(settings.margin_bands);
  const ending = priceEndingOf(settings.merchant_fields);
  const forStore = `merchant_record_id=eq.${encodeURIComponent(merchantId)}`;
  const prices = new Map();

  for (let i = 0; i < skus.length; i += 100) {
    const list = skus.slice(i, i + 100).map((s) => `"${String(s).replace(/"/g, "")}"`).join(",");
    const rows = await readAllRows(
      `autoprice_listings?select=sku,size,status,basis&${forStore}&sku=in.(${encodeURIComponent(list)})&order=sku.asc,size.asc`
    ).catch(() => []);

    for (const r of rows) {
      const sku = catalogueSku(r.sku);
      if (!prices.has(sku)) prices.set(sku, new Map());
      const open = r.status === "open" && Number(r.basis) > 0;
      prices.get(sku).set(normalizeSize(r.size), open ? bandPrice(Number(r.basis), bands, ending) : null);
    }
  }

  return prices;
}

app.get("/api/autopricing", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const settings = await autopricingSettings(merchantId);

    if (!settings) return res.json({ ok: true, enabled: false });

    const plan = {
      subscribed: settings.subscribed,
      free_limit: settings.free_limit,
      used: settings.subscribed ? null : (await liveAutopricing(merchantId)).size
    };

    if (settings.preparing) return res.json({ ok: true, enabled: true, preparing: true, message: PREPARING, bands: [], ...plan });

    const record = { fields: settings.merchant_fields };

    res.json({
      ok: true,
      enabled: true,
      ...plan,
      bands: cleanBands(settings.margin_bands),
      price_ending: priceEndingOf(record?.fields),
      updated_at: settings.updated_at
    });
  } catch (err) {
    console.error("Failed to read autopricing:", err);
    res.status(500).json({ error: "Could not read autopricing", details: err.message });
  }
});

app.get("/api/autopricing/preview", async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const settings = await autopricingSettings(merchantId);

    if (!settings) return res.status(403).json({ error: "Autopricing is not switched on for your store." });
    if (settings.preparing) return res.status(409).json({ error: PREPARING });

    const record = { fields: settings.merchant_fields };
    const [answer] = await Promise.all([
      supabaseRpc("autoprice_preview", {
        p_merchant: merchantId,
        p_search: asText(req.query.search).trim() || null,
        p_live: ["yes", "no"].includes(asText(req.query.live)) ? asText(req.query.live) : null,
        p_limit: Math.min(Math.max(Number(req.query.limit) || 40, 1), 100),
        p_offset: Math.max(Number(req.query.offset) || 0, 0)
      })
    ]);

    const bands = cleanBands(settings.margin_bands);
    const ending = priceEndingOf(record?.fields);
    const items = (answer?.items || []).map((item) => ({
      ...item,
      sizes: (item.sizes || []).map((s) => {
        const basis = Number(s.basis);
        const open = s.status === "open" && basis > 0;

        const keep = s.price_mode === "own";

        return {
          id: s.id ?? null,
          size: s.size,
          shop_price: s.shop_price === null ? null : Number(s.shop_price),
          custom_price: s.custom_price === null ? null : Number(s.custom_price),
          source: open ? s.source : null,
          // Custom Price: the store's own, autopricing leaves it alone.
          // Keep my price (price_mode own): the store's own price, never moved.
          will_be: keep || Number(s.custom_price) > 0 ? null : open ? bandPrice(basis, bands, ending) : null,
          state: keep ? "own" : Number(s.custom_price) > 0 ? "custom" : open ? "priced" : s.status ? "no_price" : "not_read_yet"
        };
      })
    }));

    res.json({ ok: true, total: answer?.total || 0, live: answer?.live || 0, items });
  } catch (err) {
    console.error("Failed to read the autopricing preview:", err);
    res.status(500).json({ error: "Could not read the preview", details: err.message });
  }
});

app.post("/api/autopricing/margins", express.json({ limit: "10kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const settings = await autopricingSettings(merchantId);

    if (settings?.preparing) return res.status(409).json({ error: PREPARING });
    if (!settings) {
      return res.status(403).json({ error: "Autopricing is not switched on for your store." });
    }

    const { bands, error } = await saveStoreMargins(merchantId, settings.merchant_fields, req.body?.bands);

    if (error) return res.status(400).json({ error });

    res.json({ ok: true, bands });
  } catch (err) {
    console.error("Failed to save autopricing margins:", err);
    res.status(500).json({ error: "Could not save your margins", details: err.message });
  }
});

/*
 * The store's price ending (Merchants "Price Ending"), set by the store itself
 * from the Autopricing tab. The same field every price Lojiq sets in this shop
 * follows (consignment stock too), so the shop keeps one look.
 */
app.post("/api/autopricing/price-ending", express.json({ limit: "1kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const settings = await autopricingSettings(merchantId);

    if (!settings) {
      return res.status(403).json({ error: "Autopricing is not switched on for your store." });
    }

    const ending = Math.round(Number(req.body?.ending) * 100) / 100;

    if (!Number.isFinite(ending) || priceEndingOf({ "Price Ending": ending }) !== ending) {
      return res.status(400).json({ error: "Choose cents below €1 (like 0.50) or a last digit from 1 to 9." });
    }

    await savePriceEnding(merchantId, settings.merchant_fields, ending);

    res.json({ ok: true, price_ending: ending });
  } catch (err) {
    console.error("Failed to save the price ending:", err);
    res.status(500).json({ error: "Could not save your price ending", details: err.message });
  }
});

app.post("/api/autopricing/live", express.json({ limit: "50kb" }), async (req, res) => {
  try {
    const merchantId = await shelfMerchantId(req, res);

    if (!merchantId) return;

    const settings = await autopricingSettings(merchantId);

    if (settings?.preparing) return res.status(409).json({ error: PREPARING });
    if (!settings) {
      return res.status(403).json({ error: "Autopricing is not switched on for your store." });
    }

    const live = req.body?.live === true;
    const forStore = `merchant_record_id=eq.${encodeURIComponent(merchantId)}`;

    /*
      all: every active product in the catalogue, or every one matching the
      search the store has open - the first "put it all live". Sizes on Keep
      my price or a Custom Price stay as they are either way.
    */
    if (req.body?.all === true) {
      // Everything at once is the subscription; the free plan goes product by product (refuseAutopricing).
      if (live && !settings.subscribed) {
        return res.status(403).json({ error: `Autopricing is free for ${FREE_AUTOPRICING} products. For your whole catalogue, see the Pricing tab.` });
      }

      const search = asText(req.body?.search).replace(/[^\p{L}\p{N} .\-\/]/gu, "").trim();
      const filter = search ? `&or=(sku.ilike.*${encodeURIComponent(search)}*,name.ilike.*${encodeURIComponent(search)}*)` : "";
      const all = [];

      // Paged: Supabase hands out at most 1000 rows at a time.
      for (let offset = 0; ; offset += 1000) {
        const page = await supabaseCall(
          `store_catalogue_products?select=sku&${forStore}&status=eq.active${filter}&order=sku.asc&limit=1000&offset=${offset}`
        );

        all.push(...(page || []).map((r) => asText(r.sku).trim().toUpperCase()).filter(Boolean));
        if (!page || page.length < 1000) break;
      }

      const skus = [...new Set(all)];

      if (!skus.length) return res.status(404).json({ error: "No products match." });

      for (let i = 0; i < skus.length; i += 200) {
        const chunk = skus.slice(i, i + 200);

        if (live) {
          await supabaseCall("autoprice_live?on_conflict=merchant_record_id,sku", {
            method: "POST",
            headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
            body: JSON.stringify(chunk.map((sku) => ({ merchant_record_id: merchantId, sku })))
          });
        } else {
          const list = chunk.map((s) => `"${s.replace(/"/g, "")}"`).join(",");

          await supabaseCall(`autoprice_live?${forStore}&sku=in.(${encodeURIComponent(list)})`, {
            method: "DELETE",
            headers: { Prefer: "return=minimal" }
          });
        }
      }

      return res.json({ ok: true, live, changed: skus.length });
    }

    const skus = [...new Set((Array.isArray(req.body?.skus) ? req.body.skus : []).map((s) => asText(s).trim().toUpperCase()).filter(Boolean))];

    if (!skus.length || skus.length > 500) return res.status(400).json({ error: "Choose between 1 and 500 products." });

    if (live) {
      const refused = await refuseAutopricing(merchantId, skus);
      if (refused) return res.status(refused.status).json({ error: refused.error });

      // Only products from this store's own catalogue (its own spelling, a few lower case).
      const list = [...new Set(skus.flatMap((s) => [s, s.toLowerCase()]))].map((s) => `"${s.replace(/"/g, "")}"`).join(",");
      const known = await supabaseCall(
        `store_catalogue_products?select=sku&${forStore}&sku=in.(${encodeURIComponent(list)})`
      ).catch(() => []);
      const mine = [...new Set((known || []).map((r) => asText(r.sku).toUpperCase()))].filter((s) => skus.includes(s));

      if (!mine.length) return res.status(404).json({ error: "Those products are not in your catalogue." });

      await supabaseCall("autoprice_live?on_conflict=merchant_record_id,sku", {
        method: "POST",
        headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
        body: JSON.stringify(mine.map((sku) => ({ merchant_record_id: merchantId, sku })))
      });

      return res.json({ ok: true, live: true, changed: mine.length });
    }

    const list = skus.map((s) => `"${s.replace(/"/g, "")}"`).join(",");

    await supabaseCall(`autoprice_live?${forStore}&sku=in.(${encodeURIComponent(list)})`, {
      method: "DELETE",
      headers: { Prefer: "return=minimal" }
    });

    res.json({ ok: true, live: false, changed: skus.length });
  } catch (err) {
    console.error("Failed to change live products:", err);
    res.status(500).json({ error: "Could not change your live products", details: err.message });
  }
});


app.get("/api/orders", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);
    const view = asText(req.query.view) || "open";
    const search = asText(req.query.search).toLowerCase();
    const pageSize = Math.min(Number(req.query.page_size || 20), 50);
    const offset = asText(req.query.offset);

    // FIXED - the source belongs in the key. Without it the two sections
    // share one cache entry: whichever list is asked for first is the one
    // the other gets back, which showed as a count of 1 above an empty
    // table. The counts cache had the same hole and was fixed with it.
    const cacheKey = [
      merchantId,
      view,
      asText(req.query.source).toLowerCase(),
      search,
      pageSize,
      offset
    ].join("::");
    
    const cachedOrders = ordersCache.get(cacheKey);
    
    if (cachedOrders && Date.now() - cachedOrders.createdAt < ORDERS_CACHE_TTL_MS) {
      return res.json(cachedOrders.data);
    }

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    // CHANGED - the caller says which of the two lists it wants.
    //
    // This used to read the merchant: manual intake meant Member WTBs, and
    // everything else meant store orders. A store with both then had one
    // list that had to mean two things - and one price column that had to
    // be a selling price and a maximum at the same time. The portal now
    // shows them as two sections and asks for one at a time.
    //
    // Defaults to whichever the store actually has, so a caller that sends
    // nothing keeps the old behaviour exactly.
    const requestedSource = asText(req.query.source).toLowerCase();

    // "all" asks for both lists at once. Money is money: on the Finance
    // views a store should see everything it owes in one place, or it
    // cannot put several of them into one payment. It falls through to the
    // store path below, which appends the manual rows once it has its own.
    const wantsRequests = requestedSource && requestedSource !== "all"
      ? requestedSource === "requests"
      : merchantHasManualOrders(merchant) && !merchantHasStoreOrders(merchant);

    if (wantsRequests) {
      const { records, offset: nextOffset } = await fetchMemberWtbOrders({
        merchant,
        view,
        pageSize,
        offset,
        search
      });

      const offerDates = await fetchMemberWtbOfferDates(records);
      const couriers = await fetchMemberWtbCouriers(records, view);

      // CHANGED - the search is in the Airtable formula now, so every page
      // that comes back already matches. No second filter here.
      const orders = records.map((record) =>
        mapMemberWtbRecord(record, view, offerDates, couriers)
      );

      const responseData = {
        merchant: {
          id: merchant.id,
          store_name: merchant.store_name,

          // NEW - the whole snapshot, sent with every list rather than only
          // at login. The portal keeps its merchant in localStorage and
          // nothing ever logs a store out, so without this a change in
          // Airtable would not reach a store until they happened to sign in
          // again - which for some of them is never.
          portal_email: merchant.portal_email,
          stockx_account_mode: merchant.stockx_account_mode,
          goat_account_mode: merchant.goat_account_mode,
          order_intake: merchant.order_intake,
          hide_returns: merchant.hide_returns,
          has_shopify: merchant.has_shopify
        },
        view,
        count: orders.length,
        next_offset: nextOffset,
        has_more: !!nextOffset,
        orders
      };

      ordersCache.set(cacheKey, {
        createdAt: Date.now(),
        data: responseData
      });

      return res.json(responseData);
    }

    const safeStoreName = escapeFormulaValue(merchant.store_name);
    const viewFormula = buildOrderViewFormula(view, merchant);

    const formulaParts = [
      `TRIM({Store Name} & '') = '${safeStoreName}'`
    ];

    if (viewFormula) formulaParts.push(viewFormula);

    const cutoffFormula = fulfilledCutoffFormula(view, merchant, "Order Date");
    if (cutoffFormula) formulaParts.push(cutoffFormula);

    const searchFormula = airtableSearchFormula(search, STORE_ORDER_SEARCH_FIELDS);
    if (searchFormula) formulaParts.push(searchFormula);

    const airtableUrl = new URL(
      `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE)}`
    );
    
    airtableUrl.searchParams.set("filterByFormula", `AND(${formulaParts.join(",")})`);
    airtableUrl.searchParams.set("pageSize", String(pageSize));
    airtableUrl.searchParams.set("sort[0][field]", "Order Date");
    airtableUrl.searchParams.set("sort[0][direction]", "desc");
    
    if (offset) {
      airtableUrl.searchParams.set("offset", offset);
    }

    // Disabled because Airtable rejects Issue Status in fields[].
    // We fetch all fields and still map only what we need below.
    // ORDER_FIELDS.forEach((field, index) => {
    //   airtableUrl.searchParams.set(`fields[${index}]`, field);
    // });
        
    const airtableResponse = await fetch(airtableUrl, {
      headers: {
        Authorization: `Bearer ${AIRTABLE_TOKEN}`
      }
    });
    
    const airtableData = await airtableResponse.json();
    
    if (!airtableResponse.ok) {
      console.error("Airtable status:", airtableResponse.status);
      console.error("Airtable request URL:", airtableUrl.toString());
      console.error("Airtable error body:", JSON.stringify(airtableData, null, 2));
    
      throw new Error(
        airtableData?.error?.message ||
        airtableData?.error?.type ||
        "Airtable request failed"
      );
    }
    
    const records = airtableData.records || [];
    const nextOffset = airtableData.offset || "";

    let orders = await Promise.all(records.map(async (record) => {
      const f = record.fields;
    
      const preferredCourier =
        view === "label_requests"
          ? await getPreferredCourierFromOrderFields(f)
          : "";
    
      return {
        id: record.id,

        order_number: displayValue(f["Shopify Order Number"]),
        product: displayValue(f["Shopify Product Name"]),
        sku: displayValue(f["SKU"]),
        size: displayValue(f["Size"]),
        brand: displayValue(f["Brand"]),
        selling_price: moneyValue(f["Selling Price"]),
        active_bid: moneyValue(f["CurrentBid"]),
        second_active_bid: moneyValue(f["SecondCurrentBid"]),
        buying_price: moneyValue(f["Final StockX Price"]),
        order_status: displayValue(f["StockX Order Status"]),
        second_buying_price: moneyValue(f["Second Final StockX Price"]),
        second_extra_profit: moneyValue(f["Second Extra Profit"]),
        second_stockx_order_number: displayValue(f["Second StockX Order Number"]),
        second_order_status: displayValue(f["Second StockX Order Status"]),
        date: dateValue(f["Order Date"]),

        offer: moneyValue(f["Offer To Store"]),
        offer_date: dateValue(f["Offer Sent At"]),
        offer_vat_type: displayValue(f["Offer VAT Type"]),
        eta: displayValue(f["Estimated Time"]),

        allocated_price: moneyValue(f["Final Buying Price"]),
        vat: moneyValue(f["Buying VAT Amount"]),
        invoice_price: moneyValue(f["Invoice Price (VAT Included)"]),
        invoice_status: displayValue(f["Invoice Status"]),
        // Only whether there is one and its number; the PDF itself comes from
        // /api/invoices/:id, which checks the signed session first.
        has_invoice: Boolean(displayValue(f["Rompslomp Invoice ID"])),
        invoice_number: displayValue(f["Rompslomp Invoice Number"]),
        payment_link: displayValue(f["Payment Link"]),
        mollie_payment_id: displayValue(f["Mollie Payment ID"]),
        paid_at: dateValue(f["Paid At"]),
        vat_type: (() => {
          const originalVat = displayValue(f["VAT Type"]);
          const country = displayValue(f["Client Country"]).toLowerCase();
        
          if (originalVat === "Margin") {
            return "Margin";
          }
        
          return country === "netherlands"
            ? "VAT21"
            : "VAT0";
        })(),

        fulfillment_status: displayValue(f["Fulfillment Status"]),
        shipping_status: displayValue(f["Shipping Status"]),
        status: getPortalStatus(f, view),
        preferred_courier: preferredCourier,

        supplier_shipping_status: getAllocatedSupplierShippingStatus(f),
        warehouse_tracking: getAllocatedTrackingNumber(f),
        tracking_number:
          view === "stockx_orders"
            ? displayValue(f["StockX Tracking Number"])
            : view === "stockx_second_orders"
              ? displayValue(f["Second StockX Tracking Number"])
              : displayValue(f["Tracking Number"]),
        
        tracking_url:
          view === "stockx_orders"
            ? displayValue(f["StockX Tracking URL"])
            : view === "stockx_second_orders"
              ? displayValue(f["Second StockX Tracking URL"])
              : displayValue(f["Tracking URL"]),
        issue_status: displayValue(f["Issue Status"]),
        issue_notes: displayValue(f["Issue Notes"])
      };
    }));

    // The manual half of a "both" store, appended to the store orders it
    // already has. Only on the first page: the offset below belongs to the
    // order log, so repeating these on page two would list them twice.
    //
    // Fetched whole rather than paged. These are the money views, where a
    // list runs to tens of rows, not thousands - and a payment can only
    // bundle what is on the screen anyway.
    if (requestedSource === "all" && !offset && merchantHasManualOrders(merchant)) {
      const { records: manualRecords } = await fetchMemberWtbOrders({
        merchant,
        view,
        pageSize: 100,
        offset: "",
        search
      });

      const manualOfferDates = await fetchMemberWtbOfferDates(manualRecords);
      const manualCouriers = await fetchMemberWtbCouriers(manualRecords, view);

      orders = [
        ...orders,
        ...manualRecords.map((record) =>
          mapMemberWtbRecord(record, view, manualOfferDates, manualCouriers)
        )
      ];
    }

    // CHANGED - no filter on the page here any more: both fetches above put
    // the search in their Airtable formula.

    const responseData = {
      merchant: {
        id: merchant.id,
        store_name: merchant.store_name,
        portal_email: merchant.portal_email,
        stockx_account_mode: merchant.stockx_account_mode,
        goat_account_mode: merchant.goat_account_mode,
        order_intake: merchant.order_intake,
        hide_returns: merchant.hide_returns,
        has_shopify: merchant.has_shopify
      },
      view,
      count: orders.length,
      next_offset: nextOffset,
      has_more: !!nextOffset,
      orders
    };
    
    ordersCache.set(cacheKey, {
      createdAt: Date.now(),
      data: responseData
    });
    
    res.json(responseData);
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: "Failed to load orders",
      details: err.message
    });
  }
});

app.get("/api/orders/counts", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    // Counts belong to one section, so the key carries it too - otherwise a
    // store with both sections sees the first one's numbers on the second.
    const requestedSource = asText(req.query.source).toLowerCase();

    const cacheKey = `counts:${merchantId}:${requestedSource || "default"}`;
    const cached = countsCache.get(cacheKey);

    if (cached && Date.now() - cached.createdAt < CACHE_TTL_MS) {
      return res.json(cached.data);
    }

    const merchant = await getCachedMerchant(merchantId);
    const safeStoreName = escapeFormulaValue(merchant.store_name);

    const wantsRequests = requestedSource
      ? requestedSource === "requests"
      : merchantHasManualOrders(merchant) && !merchantHasStoreOrders(merchant);

    const views = [
      "open",
      "offers",
      "processing",
      "allocated",
      "label_requests",
      "open_payments",
      "payment_history",
      "ready_to_ship",
      "shipped",
      "fulfilled",
      "issues",
      "returns",
      "inventory",
      "stockx_active_bids",
      "stockx_active_second_bids",
      "stockx_orders",
      "stockx_second_orders"
    ];

    const counts = {};

    await Promise.all(
      views.map(async (view) => {
    
        if (view === "returns") {
          if (merchant.hide_returns) {
            counts[view] = 0;
            return;
          }

          // Narrowed on Store Name the way /api/returns lists them, instead
          // of reading the whole table on every count; the Client check below
          // still decides, as it does there.
          const records = await airtable(AIRTABLE_RETURNS_TABLE)
            .select({
              fields: ["Shopify Order Number", "Client"],
              filterByFormula: `TRIM({Store Name} & '') = '${safeStoreName}'`
            })
            .all();
    
          counts[view] = records.filter((record) =>
            linkedRecordIncludes(record.fields["Client"], merchantId)
          ).length;
    
          return;
        }
    
        if (view === "inventory") {
          const sellerIds = merchant.seller_ids || [];
        
          if (!sellerIds.length) {
            counts[view] = 0;
            return;
          }
        
          const sellerFormula = `OR(${sellerIds
            .map((sellerId) => `FIND('${escapeFormulaValue(sellerId)}', ARRAYJOIN({Seller Record ID}))`)
            .join(",")})`;
        
          const records = await airtable(AIRTABLE_INVENTORY_TABLE)
            .select({
              fields: ["Product Name"],
              filterByFormula: sellerFormula
            })
            .all();
        
          counts[view] = records.length;
        
          return;
        }
        
        if (wantsRequests) {
          counts[view] = await countMemberWtbView({ merchant, view });
          return;
        }

        const viewFormula = buildOrderViewFormula(view, merchant);
        
        const formulaParts = [
          `TRIM({Store Name} & '') = '${safeStoreName}'`
        ];
        
        if (viewFormula) formulaParts.push(viewFormula);

        const cutoffFormula = fulfilledCutoffFormula(view, merchant, "Order Date");
        if (cutoffFormula) formulaParts.push(cutoffFormula);
        
        const records = await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE)
          .select({
            fields: ["Shopify Order Number"],
            filterByFormula: `AND(${formulaParts.join(",")})`
          })
          .all();
        
        counts[view] = records.length;
      })
    );

    const data = { counts };

    countsCache.set(cacheKey, {
      createdAt: Date.now(),
      data
    });

    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({
      error: "Failed to load counts",
      details: err.message
    });
  }
});

app.get("/api/returns", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);
    const search = asText(req.query.search).toLowerCase();
    const pageSize = Math.min(Number(req.query.page_size || 20), 50);
    const offset = asText(req.query.offset);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    if (merchant.hide_returns) {
      return res.json({
        merchant: { id: merchant.id, hide_returns: true },
        view: "returns",
        count: 0,
        next_offset: "",
        has_more: false,
        orders: []
      });
    }

    const safeStoreName = escapeFormulaValue(merchant.store_name);

    const airtableUrl = new URL(
      `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent(AIRTABLE_RETURNS_TABLE)}`
    );

    airtableUrl.searchParams.set(
      "filterByFormula",
      `TRIM({Store Name} & '') = '${safeStoreName}'`
    );
    airtableUrl.searchParams.set("pageSize", String(pageSize));
    airtableUrl.searchParams.set("sort[0][field]", "Created At");
    airtableUrl.searchParams.set("sort[0][direction]", "desc");

    if (offset) {
      airtableUrl.searchParams.set("offset", offset);
    }

    const airtableResponse = await fetch(airtableUrl, {
      headers: {
        Authorization: `Bearer ${AIRTABLE_TOKEN}`
      }
    });

    const airtableData = await airtableResponse.json();

    if (!airtableResponse.ok) {
      throw new Error(
        airtableData?.error?.message ||
        airtableData?.error?.type ||
        "Airtable request failed"
      );
    }

    const records = airtableData.records || [];
    const nextOffset = airtableData.offset || "";

    let returns = records
      .filter((record) => linkedRecordIncludes(record.fields["Client"], merchantId))
      .map((record) => {
        const f = record.fields || {};

        return {
          id: record.id,
          order_number: displayValue(f["Shopify Order Number"]),
          product: displayValue(f["Product Name"]),
          sku: displayValue(f["SKU"]),
          size: displayValue(f["Size"]),
          return_created: dateValue(f["Created At"]),
          status: displayValue(f["Return Status"]),
          verified_at: dateValue(f["Verified At"]),
          packing_slip_url: displayValue(f["Packing Slip URL"]),
          tracking_number: displayValue(f["Tracking Number"]),
          tracking_url: displayValue(f["Tracking URL"]),
          condition: displayValue(f["Condition"]),
          qc_notes: displayValue(f["QC Notes"])
        };
      });

    if (search) {
      returns = returns.filter((item) =>
        Object.values(item).join(" ").toLowerCase().includes(search)
      );
    }

    res.json({
      merchant: {
        id: merchant.id,
        store_name: merchant.store_name
      },
      view: "returns",
      count: returns.length,
      next_offset: nextOffset,
      has_more: !!nextOffset,
      orders: returns
    });
  } catch (err) {
    console.error("Failed to load returns:", err);

    res.status(500).json({
      error: "Failed to load returns",
      details: err.message
    });
  }
});

/*
 * Cancelling a want-to-buy, which Open Orders lists next to store orders.
 *
 * Kept apart from the order-log branch on purpose: the two live in
 * different tables, are owned through different fields, and end in a
 * different status. A want-to-buy that never found stock is cancelled, not
 * "Store Fulfilled".
 */
async function cancelMemberWtbForMerchant({ res, merchant, record }) {
  const f = record.fields || {};

  // Same ownership rule the listing uses: the buyer on a want-to-buy is a
  // seller record, and Merchants links to it through "Seller ID".
  const rawBuyer = f["Buyer Seller Record ID"];

  const buyerRecordIds = Array.isArray(rawBuyer)
    ? rawBuyer.join(",")
    : String(rawBuyer || "");

  const ownedByMerchant = (merchant.seller_ids || []).some(
    (sellerId) => sellerId && buyerRecordIds.includes(sellerId)
  );

  if (!ownedByMerchant) {
    return res.status(403).json({ error: "Not allowed for this merchant" });
  }

  const currentStatus = displayValue(f["Fulfillment Status"]);

  // Once a seller is committed the store cannot walk away on its own.
  const lockedStatuses = new Set([
    "Confirmed",
    "Allocated",
    "Awaiting Label",
    "Requested Label",
    "Ready To Ship",
    "Ready to Ship",
    "Fulfilled"
  ]);

  if (lockedStatuses.has(currentStatus)) {
    return res.status(409).json({
      error: "This order can no longer be cancelled",
      current_status: currentStatus
    });
  }

  await airtable(AIRTABLE_MEMBER_WTBS_TABLE).update(record.id, {
    "Fulfillment Status": "Cancelled"
  });

  return res.json({
    ok: true,
    record_id: record.id,
    fulfillment_status: "Cancelled"
  });
}

app.post("/api/orders/:recordId/cancel", async (req, res) => {
  try {
    const recordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);

    if (!recordId) {
      return res.status(400).json({ error: "Missing recordId" });
    }

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    // NEW - Open Orders shows want-to-buys alongside store orders, but this
    // route only ever knew the order log.
    //
    // Airtable resolves a record id base-wide, so .find() on the wrong table
    // quietly returned the want-to-buy anyway - with the wrong shape. It has
    // no "Store Name", so the check below refused a store its own want-to-buy
    // with "Not allowed for this merchant". Seen on MWTB-000409.
    const memberWtb = await airtable(AIRTABLE_MEMBER_WTBS_TABLE)
      .find(recordId)
      .catch(() => null);

    // Identified by a field only that table has, rather than by trusting
    // which table the lookup was aimed at.
    if (memberWtb && displayValue(memberWtb.fields?.["Member WTB ID"])) {
      clearCountsForMerchant(merchantId);
      ordersCache.clear();

      return cancelMemberWtbForMerchant({ res, merchant, record: memberWtb });
    }

    const order = await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).find(recordId);

    const orderStoreName = displayValue(order.fields["Store Name"]);
    const currentStatus = displayValue(order.fields["Fulfillment Status"]);

    if (orderStoreName !== merchant.store_name) {
      return res.status(403).json({ error: "Not allowed for this merchant" });
    }

    const lockedStatuses = new Set([
      "Allocated",
      "Awaiting Label",
      "Requested Label",
      "Ready To Ship",
      "Ready to Ship",
      "Fulfilled",
      "GOAT Processing",
      "StockX Processing",
      "Claim Processing",
      "Dewu Processing"
    ]);

    if (lockedStatuses.has(currentStatus)) {
      return res.status(409).json({
        error: "This order can no longer be cancelled",
        current_status: currentStatus
      });
    }

    await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).update(recordId, {
      "Fulfillment Status": "Store Fulfilled"
    });

    /*
      Said out loud, because "Store Fulfilled" is written from here, from two
      Discord buttons and by the SneakerAsk poller, and only the poller leaves
      a mark of its own. Without this line, working out which of them took an
      order off our hands means reading Airtable's field history. ORD-027571
      cost an afternoon that way.
    */
    console.log(
      `${displayValue(order.fields["Order ID"]) || recordId}: cancelled in the portal by ` +
        `${merchant.store_name || merchantId}, was "${currentStatus}", now Store Fulfilled.`
    );

    clearCountsForMerchant(merchantId);
    ordersCache.clear();

    res.json({
      ok: true,
      record_id: recordId,
      fulfillment_status: "Store Fulfilled"
    });
  } catch (err) {
    console.error("Cancel order failed:", err);

    res.status(500).json({
      error: "Failed to cancel order",
      details: err.message
    });
  }
});

app.post("/api/orders/:recordId/remove-second-bid", async (req, res) => {
  try {
    const recordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);

    if (!recordId) {
      return res.status(400).json({ error: "Missing recordId" });
    }

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const order = await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).find(recordId);

    const orderStoreName = displayValue(order.fields["Store Name"]);

    if (orderStoreName !== merchant.store_name) {
      return res.status(403).json({ error: "Not allowed for this merchant" });
    }

    await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).update(recordId, {
      "Remove Second Bid?": true
    });

    clearCountsForMerchant(merchantId);
    ordersCache.clear();

    res.json({
      ok: true,
      record_id: recordId
    });
  } catch (err) {
    console.error("Remove second bid failed:", err);

    res.status(500).json({
      error: "Failed to remove second bid",
      details: err.message
    });
  }
});

app.post("/api/orders/:recordId/offer", async (req, res) => {
  try {
    const recordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);
    const action = asText(req.body.action).toLowerCase();

    if (!recordId) {
      return res.status(400).json({ error: "Missing recordId" });
    }

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    if (!["accept", "deny"].includes(action)) {
      return res.status(400).json({ error: "Invalid action" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const order = await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).find(recordId);

    const orderStoreName = displayValue(order.fields["Store Name"]);

    if (orderStoreName !== merchant.store_name) {
      return res.status(403).json({ error: "Not allowed for this merchant" });
    }

    if (action === "accept") {
      await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).update(recordId, {
        "Offer Accepted?": true,
        "Offer Denied?": false,
        "Fulfillment Status": "Confirmed"
      });
    }

    if (action === "deny") {
      const offerText = displayValue(order.fields["Offer To Store"]);

      await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).update(recordId, {
        "Offer Denied?": true,
        "Offer Notes": offerText
          ? `❌ Store Denied offer ${offerText}`
          : "❌ Store Denied offer"
      });
    }

    clearCountsForMerchant(merchantId);
    ordersCache.clear();

    res.json({
      ok: true,
      record_id: recordId,
      action
    });
  } catch (err) {
    console.error("Offer action failed:", err);

    res.status(500).json({
      error: "Failed to process offer action",
      details: err.message
    });
  }
});

// ---------------------------------------------------------------------
// NEW — additive only: Open pill for the Lojiq Portal's Offers tab.
// Combines both halves built on kickz-caviar-portal-main (fresh,
// never-countered offers + genuine seller counter-back rounds) into
// one response, same thin-proxy pattern as the existing
// /counter-offer endpoint below (resolve merchant → store_name, call
// kickz-caviar-portal with the shared secret, never expose that
// secret to the browser).
// ---------------------------------------------------------------------
// NEW — additive only: Fase 2, the Countered pill — the store's own
// pending counter, awaiting the seller. Single fetch, no fresh-items
// merge needed (Countered has no "fresh" equivalent — every item here
// already has an active round).
app.get("/api/orders/offers-countered", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    if (!COUNTER_OFFERS_SECRET) {
      return res.status(500).json({ error: "Missing COUNTER_OFFERS_SECRET" });
    }

    const storeNameParam = encodeURIComponent(merchant.store_name);

    const response = await fetch(`${KICKZ_PORTAL_BASE_URL}/api/dashboard/store-counter-offers?store_name=${storeNameParam}&filter=countered`, {
      headers: { "x-kc-secret": COUNTER_OFFERS_SECRET }
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || data.details || "Failed to load countered offers");
    }

    const items = (data.items || []).map((item) => ({ ...item, round_type: "countered" }));

    res.json({ count: items.length, items });
  } catch (err) {
    console.error("Failed to load countered offers:", err);
    res.status(500).json({
      error: "Failed to load countered offers",
      details: err.message
    });
  }
});

// NEW — additive only: Denied pill data, mirroring the Kickz Caviar
// Portal Buying section's Denied pill. Same shape as offers-countered
// but asks the already-existing kickz backend for filter=denied. No
// negotiation logic here — pure proxy.
app.get("/api/orders/offers-denied", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    if (!COUNTER_OFFERS_SECRET) {
      return res.status(500).json({ error: "Missing COUNTER_OFFERS_SECRET" });
    }

    const storeNameParam = encodeURIComponent(merchant.store_name);

    const response = await fetch(`${KICKZ_PORTAL_BASE_URL}/api/dashboard/store-counter-offers?store_name=${storeNameParam}&filter=denied`, {
      headers: { "x-kc-secret": COUNTER_OFFERS_SECRET }
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || data.details || "Failed to load denied offers");
    }

    const items = (data.items || []).map((item) => ({ ...item, round_type: "denied" }));

    res.json({ count: items.length, items });
  } catch (err) {
    console.error("Failed to load denied offers:", err);
    res.status(500).json({
      error: "Failed to load denied offers",
      details: err.message
    });
  }
});

app.get("/api/orders/offers-open", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    if (!COUNTER_OFFERS_SECRET) {
      return res.status(500).json({ error: "Missing COUNTER_OFFERS_SECRET" });
    }

    const storeNameParam = encodeURIComponent(merchant.store_name);

    const [freshResponse, counteredResponse] = await Promise.all([
      fetch(`${KICKZ_PORTAL_BASE_URL}/api/dashboard/store-offers?store_name=${storeNameParam}`, {
        headers: { "x-kc-secret": COUNTER_OFFERS_SECRET }
      }),
      fetch(`${KICKZ_PORTAL_BASE_URL}/api/dashboard/store-counter-offers?store_name=${storeNameParam}&filter=open`, {
        headers: { "x-kc-secret": COUNTER_OFFERS_SECRET }
      })
    ]);

    const [freshData, counteredData] = await Promise.all([
      freshResponse.json(),
      counteredResponse.json()
    ]);

    if (!freshResponse.ok) {
      throw new Error(freshData.error || freshData.details || "Failed to load fresh offers");
    }

    if (!counteredResponse.ok) {
      throw new Error(counteredData.error || counteredData.details || "Failed to load countered offers");
    }

    const items = [
      ...(freshData.items || []).map((item) => ({ ...item, round_type: item.round_type || "fresh" })),
      ...(counteredData.items || []).map((item) => ({ ...item, round_type: item.round_type || "counter" }))
    ];

    res.json({ count: items.length, items });
  } catch (err) {
    console.error("Failed to load open offers:", err);
    res.status(500).json({
      error: "Failed to load open offers",
      details: err.message
    });
  }
});

// ---------------------------------------------------------------------
// The same three pills for the Manual Orders section.
//
// Store Orders reads the Unfulfilled Orders Log through KC's
// /api/dashboard/store-* endpoints above. Manual Orders is the same
// negotiation on a different table - and KC already exposes that side as
// /api/dashboard/buying-*, because the buyer on a Member WTB is a seller
// record, which is exactly what merchant.seller_ids holds.
//
// So these are the same thin proxies pointed at the buying half, with the
// handful of field names that differ renamed into the shape the orders
// table already reads. Nothing on the store path is touched.
//
// Before this, the Offers tab ignored the section you were standing in and
// always asked the store endpoints: a manual store saw an empty table
// under a sidebar badge that said there was an offer waiting, and a store
// with both sections saw its store offers listed under Manual as well.
// ---------------------------------------------------------------------

// The order log names things after a store order and Member WTBs after a
// want-to-buy. Two names for one column, so they are renamed once, here,
// rather than in every reader.
function mapMemberOfferItem(item, roundType) {
  return {
    ...item,

    // A denied round that never had a counter comes back tagged
    // "fresh_denied" by KC and the table keys its buttons off that, so the
    // tag is left alone and only the round type is filled in.
    round_type: item.round_type || roundType,

    order_record_id: item.member_wtb_record_id || "",
    order_number: item.order_id || "",
    selling_price: item.max_price ?? "-",

    // The store side reads this from the order's "Offer Sent At"; a fresh
    // offer here carries the date of the seller offer behind it.
    //
    // CHANGED - a round already under way sends none, and the column then sat
    // empty on exactly the rows a store looks at most. What it wants to know
    // is when the offer now on the table arrived, and for a counter round
    // that is the round's own date. Fresh offers keep their own date, so this
    // only fills in what was blank.
    offer_date: item.offer_date || item.date || "",

    // CHANGED - was blank. A want-to-buy is always supplied by a seller and a
    // seller is always quoted the same window, so unlike a store order there
    // is nothing to derive from the source.
    eta: MEMBER_WTB_ETA
  };
}

// A merchant can have more than one seller record, and the buying
// endpoints answer for one at a time. Asking for each and joining the
// answers keeps that an implementation detail of this function.
async function fetchBuyingItems(merchant, path, extraParams = {}) {
  const sellerIds = merchant.seller_ids || [];

  if (!sellerIds.length) return [];

  const pages = await Promise.all(
    sellerIds.map(async (sellerRecordId) => {
      const params = new URLSearchParams({
        seller_record_id: sellerRecordId,
        ...extraParams
      });

      const response = await fetch(
        `${KICKZ_PORTAL_BASE_URL}${path}?${params.toString()}`,
        { headers: { "x-kc-secret": COUNTER_OFFERS_SECRET } }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.details || "Failed to load offers");
      }

      return data.items || [];
    })
  );

  return pages.flat();
}

app.get("/api/orders/member-offers-open", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    // Same two halves as the store side: offers nobody has answered yet,
    // and rounds where the seller has just moved and it is our turn.
    const [fresh, countered] = await Promise.all([
      fetchBuyingItems(merchant, "/api/dashboard/buying-offers"),
      fetchBuyingItems(merchant, "/api/dashboard/buying-counter-offers", { filter: "open" })
    ]);

    const items = [
      ...fresh.map((item) => mapMemberOfferItem(item, "fresh")),
      ...countered.map((item) => mapMemberOfferItem(item, "counter"))
    ];

    res.json({ count: items.length, items });
  } catch (err) {
    console.error("Failed to load open member offers:", err);
    res.status(500).json({
      error: "Failed to load open offers",
      details: err.message
    });
  }
});

app.get("/api/orders/member-offers-countered", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    const items = (
      await fetchBuyingItems(merchant, "/api/dashboard/buying-counter-offers", {
        filter: "countered"
      })
    ).map((item) => mapMemberOfferItem(item, "countered"));

    res.json({ count: items.length, items });
  } catch (err) {
    console.error("Failed to load countered member offers:", err);
    res.status(500).json({
      error: "Failed to load countered offers",
      details: err.message
    });
  }
});

app.get("/api/orders/member-offers-denied", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    const items = (
      await fetchBuyingItems(merchant, "/api/dashboard/buying-counter-offers", {
        filter: "denied"
      })
    ).map((item) => mapMemberOfferItem(item, "denied"));

    res.json({ count: items.length, items });
  } catch (err) {
    console.error("Failed to load denied member offers:", err);
    res.status(500).json({
      error: "Failed to load denied offers",
      details: err.message
    });
  }
});

// Which KC endpoint each button on a Member WTB offer belongs to, and what
// it needs sent with it. One table rather than nine near-identical proxies:
// they differ only in the path and which ids travel along.
const MEMBER_OFFER_ACTIONS = {
  accept: (ids) => ({
    path: "/api/dashboard/buying/accept-offer",
    body: {
      member_wtb_record_id: ids.memberWtbRecordId,
      ...(ids.counterOfferRecordId ? { counter_offer_record_id: ids.counterOfferRecordId } : {}),
      ...(ids.sellerOfferRecordId ? { seller_offer_record_id: ids.sellerOfferRecordId } : {}),
      // The amount on the button is the negotiated one, not the seller's
      // original ask, so it travels with the accept. A never-countered
      // offer has nothing to override and sends neither.
      ...(Number.isFinite(ids.overridePrice)
        ? { override_price: ids.overridePrice, override_vat_type: ids.overrideVatType }
        : {})
    }
  }),

  deny_fresh: (ids) => ({
    path: `/api/dashboard/buying-offers/${encodeURIComponent(ids.memberWtbRecordId)}/deny`,
    body: { seller_offer_record_id: ids.sellerOfferRecordId }
  }),

  deny_round: (ids) => ({
    path: `/api/dashboard/buying-counter-offers/${encodeURIComponent(ids.counterOfferRecordId)}/buyer-deny`,
    body: {}
  }),

  counter_fresh: (ids) => ({
    path: "/api/dashboard/buying-counter-offers/create-from-fresh",
    body: {
      member_wtb_record_id: ids.memberWtbRecordId,
      seller_offer_record_id: ids.sellerOfferRecordId,
      price: ids.price
    }
  }),

  counter_round: (ids) => ({
    path: `/api/dashboard/buying-counter-offers/${encodeURIComponent(ids.counterOfferRecordId)}/buyer-counter`,
    body: { price: ids.price }
  }),

  edit_round: (ids) => ({
    path: `/api/dashboard/buying-counter-offers/${encodeURIComponent(ids.counterOfferRecordId)}/buyer-edit`,
    body: { price: ids.price }
  }),

  retry_round: (ids) => ({
    path: `/api/dashboard/buying-counter-offers/${encodeURIComponent(ids.counterOfferRecordId)}/retry-counter`,
    body: { price: ids.price }
  }),

  cancel_round: (ids) => ({
    path: `/api/dashboard/buying-counter-offers/${encodeURIComponent(ids.counterOfferRecordId)}/buyer-cancel`,
    body: {}
  }),

  delete_denied: (ids) => ({
    path: `/api/dashboard/buying-offers/${encodeURIComponent(ids.sellerOfferRecordId)}/buyer-delete-denied`,
    body: {}
  })
};

// Which of this merchant's seller records is the buyer on this WTB, or ""
// if none of them is.
//
// Every buying endpoint but one checks this itself; buying/accept-offer
// does not, and that is the one that creates the deal. So it is checked
// here for all of them - a store may only act on its own demand, and the
// answer doubles as the seller_record_id the KC side wants.
async function resolveMemberWtbBuyer(memberWtbRecordId, merchant) {
  const sellerIds = merchant.seller_ids || [];

  if (!memberWtbRecordId || !sellerIds.length) return "";

  const record = await airtable(AIRTABLE_MEMBER_WTBS_TABLE)
    .find(memberWtbRecordId)
    .catch(() => null);

  if (!record) return "";

  const raw = record.fields?.["Buyer Seller Record ID"];
  const buyerIds = (Array.isArray(raw) ? raw : [raw]).map((value) => asText(value));

  return sellerIds.find((sellerId) => buyerIds.includes(sellerId)) || "";
}

app.post("/api/orders/member-offers/action", async (req, res) => {
  try {
    const merchantId = asText(req.body?.merchant_id);
    const action = asText(req.body?.action);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const buildRequest = MEMBER_OFFER_ACTIONS[action];

    if (!buildRequest) {
      return res.status(400).json({ error: "Invalid action" });
    }

    if (!COUNTER_OFFERS_SECRET) {
      return res.status(500).json({ error: "Missing COUNTER_OFFERS_SECRET" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const memberWtbRecordId = asText(req.body?.member_wtb_record_id);
    const sellerRecordId = await resolveMemberWtbBuyer(memberWtbRecordId, merchant);

    if (!sellerRecordId) {
      return res.status(403).json({ error: "Not allowed for this merchant" });
    }

    const price = Number(req.body?.price);
    const overridePrice = Number(req.body?.override_price);

    const { path, body } = buildRequest({
      memberWtbRecordId,
      counterOfferRecordId: asText(req.body?.counter_offer_record_id),
      sellerOfferRecordId: asText(req.body?.seller_offer_record_id),
      price: Number.isFinite(price) ? price : undefined,
      overridePrice: Number.isFinite(overridePrice) && overridePrice > 0 ? overridePrice : undefined,
      overrideVatType: asText(req.body?.override_vat_type)
    });

    const response = await fetch(`${KICKZ_PORTAL_BASE_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-kc-secret": COUNTER_OFFERS_SECRET
      },
      body: JSON.stringify({ ...body, seller_record_id: sellerRecordId })
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      // Passed through rather than flattened to a 500: the buying side
      // answers 409 with a sentence worth reading ("This offer is no
      // longer available.") and the table shows whatever comes back.
      return res.status(response.status).json(data);
    }

    clearCountsForMerchant(merchantId);
    ordersCache.clear();

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Member offer action failed:", err);
    res.status(500).json({
      error: "Failed to process offer",
      details: err.message
    });
  }
});

// ---------------------------------------------------------------------
// NEW — additive only: Open pill actions. Thin proxies, same pattern as
// /counter-offer above — resolve merchant → store_name, forward to the
// already-proven kickz-caviar-portal endpoints with the shared secret.
// No negotiation logic lives here.
// ---------------------------------------------------------------------

// =====================================================================
// The shop - browsing Kickz Caviar stock from the Lojiq portal
//
// Everything about what is for sale lives on the Kickz Caviar side: the live
// sources, which source wins for a given SKU and size, and the markup on the
// price. These endpoints hand the question over rather than answering it
// again here. A second copy of that logic would drift from the first, and
// the drift would be in prices.
//
// One thing is deliberately different. On the Kickz Caviar page the browser
// sends its own seller_record_id along; here the buyer is resolved on the
// server from the logged-in merchant. A store therefore cannot place a want
// to buy in someone else's name, however the request is edited on the way
// out.
// =====================================================================

const buyerCache = new Map();
const BUYER_CACHE_TTL_MS = 5 * 60 * 1000;

// A merchant buys as the seller record it is linked to through "Seller ID".
// Member WTBs points at that same record, which is what makes the orders
// list and the shop agree about who someone is.
async function getMerchantBuyer(merchant) {
  const sellerIds = merchant.seller_ids || [];

  if (!sellerIds.length) {
    throw new Error("This store has no linked seller record");
  }

  const recordId = sellerIds[0];
  const cached = buyerCache.get(recordId);

  if (cached && Date.now() - cached.createdAt < BUYER_CACHE_TTL_MS) {
    return cached.buyer;
  }

  const record = await airtable(AIRTABLE_SELLERS_TABLE).find(recordId);

  const rawVatRate = Number(record.fields["Sellers VAT Rate"]);
  const country = asText(record.fields["Country"]);
  const hasVatId = !!asText(record.fields["VAT ID"]);

  const dutch = ["netherlands", "nederland", "nl"].includes(country.trim().toLowerCase());

  const buyer = {
    record_id: record.id,
    seller_id: asText(record.fields["Seller ID"]),
    trusted: record.fields["Trusted Buyer?"] === true,

    // The store's own VAT rate, so the shop can price a pair the way it
    // costs in THEIR country. Null when absent, which leaves the portal on
    // the Dutch 21% it used for everyone before.
    vat_rate: Number.isFinite(rawVatRate) && rawVatRate > 0 ? rawVatRate : null,

    country,

    // Mirrors memberWtbIsReverseCharge in the portal: a VAT number and a
    // country outside the Netherlands means we invoice without VAT. The
    // shop needs to know so it can tell a store what it will actually be
    // billed before it commits to an amount.
    reverse_charge: hasVatId && !dutch,

    // Whether this store sells to us as well as buying from us. The same
    // record carries both roles on purpose, and this is what decides
    // whether the Consignment tab exists for them at all.
    consignor: record.fields["Consignor?"] === true
  };

  if (!buyer.seller_id) {
    throw new Error("The linked seller record has no Seller ID");
  }

  buyerCache.set(recordId, { createdAt: Date.now(), buyer });

  return buyer;
}

async function kickzGet(path, params) {
  const url = new URL(`${KICKZ_PORTAL_BASE_URL}${path}`);

  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  /*
    Identify ourselves here too.

    The note on kickzPost says the GET endpoints need no proof, and that was
    true when it was written: only the body was challenged. The consignment
    reads now check a seller_record_id in the QUERY as well - a browser proves
    itself with its cookie, a service with this header - so a GET that names a
    seller needs the same thing a POST does.

    Sent whenever we have it rather than only for those routes. A portal
    endpoint that does not ask ignores it, and one rule beats a list that has
    to be kept in step with the other side.
  */
  const response = await fetch(url, {
    headers: COUNTER_OFFERS_SECRET ? { "x-kc-secret": COUNTER_OFFERS_SECRET } : {}
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.error || data.details || "Request to kickz-caviar-portal failed");
  }

  return data;
}

async function kickzPost(path, body) {
  // Every shop action carries a seller_record_id, and the portal challenges
  // any request that does - a browser proves itself with its session cookie,
  // a service with this header. Without it the answer is always 401 "Not
  // signed in", which is what Buy and Offer got: the GET endpoints above
  // need no proof, so only the two buttons that write were affected.
  if (!COUNTER_OFFERS_SECRET) {
    throw new Error("Missing COUNTER_OFFERS_SECRET");
  }

  const response = await fetch(`${KICKZ_PORTAL_BASE_URL}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-kc-secret": COUNTER_OFFERS_SECRET
    },
    body: JSON.stringify(body)
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    // The out-of-stock answer is a normal outcome, not a failure: between
    // loading the page and pressing the button someone else can have taken
    // the last pair.
    const failure = new Error(data.error || data.details || "Request to kickz-caviar-portal failed");
    failure.status = response.status;
    failure.payload = data;
    throw failure;
  }

  return data;
}

app.get("/api/shop/products", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    // Reading the merchant is what makes this endpoint refuse a stranger; the
    // catalogue itself is the same for everyone.
    const merchant = await getCachedMerchant(merchantId);

    if (refuseShopForApiStore(merchant, res)) return;

    // A store must see the price it will actually pay, VAT and all. Read
    // from their own buyer record; a store without a linked seller keeps
    // the generic catalogue rather than an error, exactly as before.
    const buyer = await getMerchantBuyer(merchant).catch(() => null);

    const data = await kickzGet("/api/buying/products", {
      search: asText(req.query.search),
      brand: asText(req.query.brand),
      sort: asText(req.query.sort),
      inventory_type: asText(req.query.inventory_type) || "all",
      buyer_vat_rate: buyer?.vat_rate ?? "",

      // NEW - who is looking, so the shop can quote this store the mark-up
      // from its own merchant record instead of the flat one. Kickz Caviar
      // resolves it there rather than trusting a number from here.
      seller_record_id: buyer?.record_id ?? ""
    });

    res.json(data);
  } catch (err) {
    console.error("Shop products failed:", err);
    res.status(500).json({ error: "Failed to load products", details: err.message });
  }
});

app.get("/api/shop/brands", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);

    if (refuseShopForApiStore(merchant, res)) return;

    res.json(await kickzGet("/api/brands", {}));
  } catch (err) {
    console.error("Shop brands failed:", err);
    res.status(500).json({ error: "Failed to load brands", details: err.message });
  }
});

// Buy now and Make an offer differ only in whether a price rides along, so
// they share everything up to the last line.
async function handleShopAction(req, res, { path, extra }) {
  const merchantId = asText(req.body?.merchant_id);
  const sku = asText(req.body?.sku);
  const size = asText(req.body?.size);
  const inventoryType = asText(req.body?.inventory_type) || "all";

  if (!merchantId || !sku || !size) {
    return res.status(400).json({ error: "Missing merchant, SKU or size" });
  }

  const merchant = await getCachedMerchant(merchantId);

  // Buy and Offer both land here, so this one line covers them both.
  if (refuseShopForApiStore(merchant, res)) return;

  const buyer = await getMerchantBuyer(merchant);

  const data = await kickzPost(path, {
    seller_record_id: buyer.record_id,
    seller_id: buyer.seller_id,
    sku,
    size,
    inventory_type: inventoryType,
    ...extra
  });

  // The new want to buy has to show up in the orders list straight away,
  // otherwise the store presses the button and nothing appears to happen.
  clearCountsForMerchant(merchantId);
  ordersCache.clear();

  res.json(data);
}

app.post("/api/shop/buy", async (req, res) => {
  try {
    await handleShopAction(req, res, { path: "/api/buying/requests", extra: {} });
  } catch (err) {
    console.error("Shop buy failed:", err);

    // Out of stock is the buyer's answer, not our error.
    if (err.status === 409) {
      return res.status(409).json(err.payload || { error: "Out Of Stock" });
    }

    res.status(500).json({ error: "Failed to place request", details: err.message });
  }
});

// A size, tidied but not narrowed.
//
// Sneaker scales are not the whole catalogue: apparel runs S / M / L / XL
// and a cap can be L/XL. A first version of this allowed digits only and
// would have refused a want-to-buy for a size M tee - 97 stock lines carry
// a letter size today, so that was not an edge case.
//
// A comma becomes a dot because 35,5 and 35.5 are the same size written
// two ways, and a shop should not have to guess which one we want.
function normalizeWtbSize(value) {
  return asText(value)
    .trim()
    .replace(/,/g, ".")
    .replace(/\s+/g, " ")
    .toUpperCase();
}

function isValidWtbSize(size) {
  return /^[A-Z0-9./ -]+$/.test(size) && /[A-Z0-9]/.test(size);
}

// The VAT profile of the store that is looking, so the shop can tell them
// what an amount they type actually means before they commit to it. No
// prices here - just which scale they are working in.
app.get("/api/shop/buyer", async (req, res) => {
  // Which store, for the log: "no linked seller record" is fixed per store in Merchants.
  let storeName = "";
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);
    storeName = merchant?.store_name || "";

    if (refuseShopForApiStore(merchant, res)) return;

    const buyer = await getMerchantBuyer(merchant);

    res.json({
      vat_rate: buyer.vat_rate,
      country: buyer.country,
      reverse_charge: buyer.reverse_charge,
      consignor: buyer.consignor
    });
  } catch (err) {
    console.error(`Shop buyer context failed for merchant ${asText(req.query.merchant_id) || "?"}${storeName ? ` (${storeName})` : ""}:`, err.message);
    res.status(500).json({ error: "Failed to load buyer details", details: err.message });
  }
});

/*
 * Consignment: the selling side of a store that also sells to us.
 *
 * Nothing here decides anything. Kickz Caviar owns what an offer is worth,
 * what a counter may be and when a pair is spoken for, and it owns it in one
 * place - so this resolves who is asking and hands the question over. That is
 * the whole design: a second front end, not a second set of rules. The
 * negotiation this store sees has to behave exactly like the one a consignor
 * sees in the Kickz Caviar portal, and the only way to be sure of that is for
 * both to be asking the same code.
 *
 * The store never names its own seller record. It comes off the merchant that
 * is signed in, the same way the shop resolves a mark-up, so a store cannot
 * ask after somebody else's stock by changing a number in a request.
 */
/*
 * Money the way the other side prints it.
 *
 * The portal's table renders a column it does not know about verbatim, so a
 * bare 150 would sit under "Selling Price" looking like a quantity. Kickz
 * Caviar's dashboard writes these with the sign attached; matching it here
 * keeps the two screens identical without teaching this table a new rule.
 */
/*
 * An amount the way the rest of the portal writes it.
 *
 * CHANGED - this was toFixed(2) with a dot, so every consignment tab read
 * "€ 115.00" while the tab beside it read "€ 160". Prices are entered as
 * whole numbers, so most of them are whole and should read clean; a real
 * decimal, like a VAT conversion landing on 107,50, still has to stay
 * visible exactly as it was computed.
 *
 * Same rule as amountForButton in the browser and moneySmartValue on the
 * Kickz Caviar side.
 */
function consignmentMoney(value) {
  /*
    FIXED - the Payout column was empty on every consignment status tab.

    Kickz Caviar hands these amounts over already written out, "€ 121", and
    this read them with Number(), which answers NaN for anything with a euro
    sign in it. So a filled column over there arrived blank over here.

    Stripping first also handles the comma: 107,50 as a decimal separator is
    not a number to JavaScript either.
  */
  const amount = Number(
    String(value ?? "").replace(/[^0-9.,-]/g, "").replace(",", ".")
  );

  if (!Number.isFinite(amount) || amount <= 0) return "";

  const isWhole = Math.abs(amount - Math.round(amount)) < 0.005;

  return isWhole
    ? `€ ${Math.round(amount)}`
    : `€ ${amount.toFixed(2).replace(".", ",")}`;
}

async function consignorFor(req, res) {
  const merchantId = asText(req.query.merchant_id || req.body?.merchant_id);

  if (!merchantId) {
    res.status(400).json({ error: "Missing merchant_id" });
    return null;
  }

  const merchant = await getCachedMerchant(merchantId);

  if (refuseShopForApiStore(merchant, res)) return null;

  const buyer = await getMerchantBuyer(merchant).catch(() => null);

  if (!buyer) {
    res.status(404).json({ error: "This store has no linked seller record" });
    return null;
  }

  // A store that does not consign has no business reading consignment data,
  // and the tab is not shown to it either - this is the same rule, enforced
  // rather than displayed.
  if (!buyer.consignor) {
    res.status(403).json({ error: "This store is not set up to consign" });
    return null;
  }

  return buyer;
}

/*
 * The six status tabs, which differ only in the endpoint behind them.
 *
 * Kickz Caviar already answers each of these for its own dashboard, keyed on
 * the seller record and nothing else. A store here reads exactly what a
 * consignor reads there, which is the point: two front ends, one set of
 * answers.
 */
for (const [tab, endpoint] of [
  ["accepted", "consignment-accepted"],
  ["confirmed", "consignment-confirmed"],
  ["label-requested", "consignment-label-requested"],
  ["ready-to-ship", "consignment-ready-to-ship"],
  ["shipped", "consignment-shipped"],
  ["delivered", "consignment-delivered"]
]) {
  app.get(`/api/consignment/${tab}`, async (req, res) => {
    try {
      const buyer = await consignorFor(req, res);
      if (!buyer) return;

      const data = await kickzGet(`/api/dashboard/${endpoint}`, {
        seller_record_id: buyer.record_id
      });

      const items = (data.items || data.orders || []).map((row) => ({
        ...row,
        payout: consignmentMoney(row.payout),
        seller_price: consignmentMoney(row.seller_price)
      }));

      res.json({ count: data.count ?? items.length, items, orders: items });
    } catch (err) {
      console.error(`Consignment ${tab} failed:`, err.message);
      res.status(500).json({ error: `Failed to load ${tab}`, details: err.message });
    }
  });
}

/*
 * Confirming or denying a match on the Accepted tab.
 *
 * A different pair of endpoints from the offer buttons, and deliberately so:
 * this answers "your price was accepted, do you still have it", which is a
 * later question than "will you take this". Same two names Kickz Caviar uses
 * for the same two buttons.
 */
for (const action of ["confirm", "deny"]) {
  app.post(`/api/consignment/accepted/${action}`, async (req, res) => {
    try {
      const buyer = await consignorFor(req, res);
      if (!buyer) return;

      const sellerOfferRecordId = asText(req.body?.seller_offer_record_id);

      if (!sellerOfferRecordId) {
        return res.status(400).json({ error: "Missing seller_offer_record_id" });
      }

      res.json(await kickzPost(`/api/dashboard/consignment-${action}`, {
        seller_record_id: buyer.record_id,
        seller_offer_record_id: sellerOfferRecordId
      }));
    } catch (err) {
      console.error(`Consignment accepted ${action} failed:`, err.message);

      res.status(err.status || 500).json({
        error: err.message || `Failed to ${action}`,
        ...(err.payload || {})
      });
    }
  });
}

/*
 * Changing or removing a pair.
 *
 * The store owns its own stock, so both go straight through - what they may
 * change and what happens after is settled on the other side, as everywhere
 * else here.
 */
/*
 * Putting stock in: one pair, or a file of them.
 *
 * The store never names its own seller record here either - both ids come off
 * the merchant that is signed in, so a file cannot be uploaded into somebody
 * else's inventory by editing a field.
 *
 * The CSV is parsed in the browser, the way the Kickz Caviar dashboard parses
 * it, and arrives here as rows. That is on purpose: a store sees which lines
 * are wrong before anything is sent, instead of finding out from a summary
 * afterwards.
 */
/*
 * Holiday mode: the days this store's consignment is paused.
 *
 * Its pairs are not listed anywhere and nobody asks it to confirm one,
 * from the first day up to and including the last, and the day after the
 * last it is back on its own. The stock itself is untouched, so it can
 * still add, edit and remove while it is away.
 *
 * Kickz Caviar keeps the dates, on the same two fields its own dashboard
 * writes, because the services that read them read one place. The seller
 * record comes off the signed-in merchant as everywhere else here, so a
 * store cannot pause anybody but itself.
 */
app.get("/api/consignment/holiday", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    res.json(await kickzGet("/api/consignment/holiday", {
      seller_record_id: buyer.record_id
    }));
  } catch (err) {
    console.error("Consignment holiday read failed:", err.message);

    res.status(err.status || 500).json({
      error: err.message || "Failed to read your holiday dates",
      ...(err.payload || {})
    });
  }
});

app.post("/api/consignment/holiday", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    res.json(await kickzPost("/api/consignment/holiday", {
      seller_record_id: buyer.record_id,
      from: asText(req.body?.from),
      until: asText(req.body?.until)
    }));
  } catch (err) {
    console.error("Consignment holiday save failed:", err.message);

    res.status(err.status || 500).json({
      error: err.message || "Failed to save your holiday dates",
      ...(err.payload || {})
    });
  }
});

app.post("/api/consignment/inventory/add", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    res.json(await kickzPost("/api/consignment/inventory/manual", {
      seller_record_id: buyer.record_id,
      seller_id: buyer.seller_id,
      sku: asText(req.body?.sku),
      size: asText(req.body?.size),
      vat_type: asText(req.body?.vat_type),
      selling_price_suggested: req.body?.selling_price_suggested,
      quantity: req.body?.quantity
    }));
  } catch (err) {
    console.error("Consignment add failed:", err.message);

    res.status(err.status || 500).json({
      error: err.message || "Failed to add the pair",
      ...(err.payload || {})
    });
  }
});

app.post("/api/consignment/inventory/csv", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];

    if (!rows.length) {
      return res.status(400).json({ error: "No rows to import" });
    }

    // Replace wipes what is there first. Kept as a separate word rather than
    // a flag, because "add" and "replace" are the difference between a busy
    // afternoon and an empty shelf.
    const mode = asText(req.body?.mode) === "replace" ? "csv-replace" : "csv-add";

    res.json(await kickzPost(`/api/consignment/inventory/${mode}`, {
      seller_record_id: buyer.record_id,
      seller_id: buyer.seller_id,
      rows
    }));
  } catch (err) {
    console.error("Consignment CSV failed:", err.message);

    res.status(err.status || 500).json({
      error: err.message || "Failed to import",
      ...(err.payload || {})
    });
  }
});

/*
 * The numbers beside the tabs.
 *
 * One call answers all eight, which is why the dashboard asks it once rather
 * than counting each tab as you arrive on it. Same here: the sidebar fills in
 * on load and after anything that changes a count.
 */
/*
 * How many sit behind each of the three pills.
 *
 * Asked in one go, so all three carry a number the moment the tab opens. It
 * used to fill only the pill you were standing on, which meant Open said 1
 * and the other two said nothing at all - and nothing reads as zero.
 */
app.get("/api/consignment/offer-counts", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const scope = { seller_record_id: buyer.record_id, scope: "consignment" };

    /*
      Only the pills we do not already have.

      Kickz Caviar spends about four seconds on each of these - it chain-traces
      every round to find the effective price - so asking for the list you are
      already looking at doubles the wait for a number you can read off the
      screen. The caller says which one it has.
    */
    const have = asText(req.query.have);
    const size = (data) => (data.items || data.orders || []).length;

    const wanted = ["open", "countered", "denied"].filter((pill) => pill !== have);

    const answers = await Promise.all(
      wanted.map((pill) =>
        pill === "open"
          ? Promise.all([
              kickzGet("/api/dashboard/wtb-open-offers", scope),
              kickzGet("/api/dashboard/wtb-counter-offers", { ...scope, filter: "open" })
            ]).then(([fresh, waiting]) => size(fresh) + size(waiting))
          : kickzGet("/api/dashboard/wtb-counter-offers", { ...scope, filter: pill }).then(size)
      )
    );

    res.json(Object.fromEntries(wanted.map((pill, index) => [pill, answers[index]])));
  } catch (err) {
    console.error("Consignment offer counts failed:", err.message);
    res.status(500).json({ error: "Failed to load offer counts", details: err.message });
  }
});

app.get("/api/consignment/counts", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const data = await kickzGet("/api/dashboard/counts", {
      seller_record_id: buyer.record_id,
      seller_id: buyer.seller_id
    });

    res.json(data.consignment || {});
  } catch (err) {
    console.error("Consignment counts failed:", err.message);
    res.status(500).json({ error: "Failed to load counts", details: err.message });
  }
});

app.get("/api/consignment/csv-status", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    res.json(await kickzGet("/api/consignment/csv-import/latest", {
      seller_record_id: buyer.record_id
    }));
  } catch (err) {
    console.error("Consignment CSV status failed:", err.message);
    res.status(500).json({ error: "Failed to read the import", details: err.message });
  }
});

app.post("/api/consignment/inventory/:id/edit", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const response = await fetch(
      `${KICKZ_PORTAL_BASE_URL}/api/consignment/inventory/${encodeURIComponent(req.params.id)}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "x-kc-secret": COUNTER_OFFERS_SECRET
        },
        body: JSON.stringify({
          seller_record_id: buyer.record_id,
          selling_price_suggested: req.body?.selling_price_suggested,
          quantity: req.body?.quantity
        })
      }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json(data);
    }

    res.json(data);
  } catch (err) {
    console.error("Consignment edit failed:", err.message);
    res.status(500).json({ error: "Failed to update the pair", details: err.message });
  }
});

app.post("/api/consignment/inventory/:id/remove", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const response = await fetch(
      `${KICKZ_PORTAL_BASE_URL}/api/consignment/inventory/${encodeURIComponent(req.params.id)}`,
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "x-kc-secret": COUNTER_OFFERS_SECRET
        },
        body: JSON.stringify({ seller_record_id: buyer.record_id })
      }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json(data);
    }

    res.json(data);
  } catch (err) {
    console.error("Consignment remove failed:", err.message);
    res.status(500).json({ error: "Failed to remove the pair", details: err.message });
  }
});

app.get("/api/consignment/inventory", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const data = await kickzGet("/api/consignment/inventory", {
      seller_record_id: buyer.record_id
    });

    /*
      Into the shape the portal's table already speaks.

      Its product cell reads product, sku, size and brand off a row, and the
      six status tabs come back saying exactly that because Kickz Caviar
      normalises them for its own dashboard. These two do not, so they are
      lined up here - one renderer, one set of keys, and no branch in the
      browser that has to remember which tab it is looking at.
    */
    const items = (data.inventory || data.items || data.data || []).map((row) => ({
      ...row,
      product: row.product_name || row.product || "",
      selling_price_suggested: consignmentMoney(row.selling_price_suggested),
      lowest_suggested_price: consignmentMoney(row.lowest_suggested_price),
      quantity: row.quantity ?? ""
    }));

    // The portal table reads data.orders; Kickz Caviar and the older offer
    // routes here answer with items. Both go out, so neither side has to be
    // taught the other's name.
    res.json({ count: items.length, items, orders: items });
  } catch (err) {
    console.error("Consignment inventory failed:", err);
    res.status(500).json({ error: "Failed to load consignment stock", details: err.message });
  }
});

/*
 * The offers on a store's consignment stock.
 *
 * FIXED - this asked /api/consignment/offers, which reads the Supabase
 * consignment_offers table. That is the OLD route, and offers on a member
 * want-to-buy have not been written there since the auto-offer replaced it.
 * The tab was empty while the offers existed, one table over.
 *
 * The Kickz Caviar dashboard reads two endpoints for this tab, and so does
 * this now:
 *
 *   Open       fresh offers AND counter rounds still waiting on the buyer
 *   Countered  rounds where the buyer came back
 *   Denied     rounds that were refused
 *
 * scope=consignment is what separates selling from buying on those routes;
 * without it you get the store's own buying offers instead.
 */
app.get("/api/consignment/offers", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const filter = asText(req.query.filter) || "open";
    const scope = { seller_record_id: buyer.record_id, scope: "consignment" };

    let items = [];

    if (filter === "open") {
      // Two lists behind one word, exactly as the dashboard reads it: an
      // offer nobody has answered yet, and a round the buyer still has.
      const [fresh, waiting] = await Promise.all([
        kickzGet("/api/dashboard/wtb-open-offers", scope),
        kickzGet("/api/dashboard/wtb-counter-offers", { ...scope, filter: "open" })
      ]);

      /*
        Tagged where they come from, because that is what decides the buttons.
        A fresh offer nobody has answered is not the same row as your own
        counter waiting on them, even though both sit under "Open".
      */
      items = [
        ...(fresh.items || fresh.orders || []).map((row) => ({ ...row, _kind: "fresh" })),
        ...(waiting.items || waiting.orders || []).map((row) => ({ ...row, _kind: "own_counter" }))
      ];
    } else {
      const denied = filter === "denied";

      const data = await kickzGet("/api/dashboard/wtb-counter-offers", {
        ...scope,
        filter: denied ? "denied" : "countered"
      });

      // A refused round and a refused fresh offer are answered differently,
      // and the endpoint says which is which where it can.
      items = (data.items || data.orders || []).map((row) => ({
        ...row,
        _kind: row._kind || (denied ? "denied" : "counter")
      }));
    }

    /*
      The three amounts a consignor decides on, under the names he sees.

      Your Offer is his own asking price, Counter Offer is what we put back,
      Current Lowest is where the market sits. Those are the field names the
      route answers with - original_offer, counter_payout, current_lowest -
      and the em-dashes on screen were me reading them off the buying side.
    */
    // consignmentMoney strips the formatting itself now, so there is nothing
    // left for this to do but name what it is.
    const money = consignmentMoney;

    const asDate = (value) => {
      if (!value) return "";

      const when = new Date(value);

      return Number.isNaN(when.getTime())
        ? String(value)
        : when.toLocaleDateString("en-GB");
    };

    /*
      CHANGED - these were filled with ?? fallbacks, which quietly picks
      whichever field happens to be there. The dashboard picks per kind of
      row, and the two disagree on every row that has both.

      Your Offer is the consignor's own position and nothing else. On a fresh
      offer that is what he asked; on anything with a round behind it, the
      price he opened with. Taking a counter payout for it would print our own
      figure under his name, which is the same mistake that put our bid in the
      market comparison.
    */
    const rows = items.map((row) => {
      const kind = asText(row._kind);

      const yourOffer = kind === "fresh" ? row.offer : row.original_offer;

      /*
        One column, two readings, exactly as the dashboard has them.

        On your own counter it is the buyer's PREVIOUS figure - the one the
        Accept button still takes. On his counter it is what he has just put
        in front of you. A fresh offer has neither, and neither does a fresh
        offer that was denied outright: nobody ever named a second number.
      */
      const buyersLastOffer =
        kind === "own_counter" || kind === "denied"
          ? row.previous_store_price
          : kind === "counter"
            ? row.counter_payout
            : "";

      return {
        ...row,
        product: row.product || row.product_name || "",
        your_offer: money(yourOffer),
        counter_offer: money(buyersLastOffer),
        current_lowest: money(row.current_lowest),

        // Lowest or Beaten, for the dot in the first column. Left blank
        // where no comparison was made, so nothing is implied by a colour.
        status: asText(row.status),

        // A denied row is dated by its refusal, everything else by itself.
        date: asDate(kind === "fresh" ? row.raw_date : (row.denied_at || row.raw_date))
      };
    });

    res.json({ count: rows.length, items: rows, orders: rows });
  } catch (err) {
    console.error("Consignment offers failed:", err.message);
    res.status(500).json({ error: "Failed to load offers", details: err.message });
  }
});

/*
 * Accept, counter and deny on a consignment offer.
 *
 * FIXED - these went to /api/consignment/offers/:id/..., which acts on the
 * Supabase consignment_offers table. What a store actually sees are counter
 * rounds in Airtable, so those buttons acted on nothing, or on the wrong row.
 *
 * The three the Kickz Caviar dashboard uses, read off it rather than assumed:
 *
 *   accept   wtb-counter-offers/:id/seller-accept
 *   deny     wtb-counter-offers/:id/seller-deny
 *   counter  seller-counter-mwtb for a want-to-buy, seller-counter otherwise
 *
 * The store's own record id rides along on every one, and it comes off the
 * signed-in merchant rather than the request, so nobody can answer somebody
 * else's round.
 */
/*
 * Every action the Kickz Caviar consignment Offers tab has, and only these.
 *
 * Which button a row carries depends on what kind of row it is, and the three
 * pills each show different kinds:
 *
 *   Open       a fresh offer nobody has answered   Edit, Delete
 *              your own counter, waiting on them    Edit, Accept previous, Delete
 *   Countered  they came back with a price          Accept, Counter, Deny
 *   Denied     a fresh offer that was refused       Retry, Delete
 *              a counter that was refused           Accept previous, Retry, Delete
 *
 * Each one is the route the dashboard calls for that button, read off it
 * rather than guessed - the last round of guessing pointed the whole tab at a
 * table nothing is written to any more.
 */
/*
 * Asking for the shipping label, from the Confirmed tab.
 *
 * The step that moves a confirmed deal forward, and the one thing on those
 * six status tabs that is an action rather than a link. Two routes because a
 * want-to-buy and a store order are not the same record; the row says which.
 */
app.post("/api/consignment/request-label", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const memberWtbRecordId = asText(req.body?.member_wtb_record_id);
    const orderRecordId = asText(req.body?.order_record_id);

    if (!memberWtbRecordId && !orderRecordId) {
      return res.status(400).json({ error: "Nothing to request a label for" });
    }

    res.json(
      memberWtbRecordId
        ? await kickzPost("/api/dashboard/member-wtb-request-label", {
            member_wtb_record_id: memberWtbRecordId,
            seller_record_id: buyer.record_id
          })
        : await kickzPost("/api/dashboard/request-label", {
            order_record_id: orderRecordId,
            seller_record_id: buyer.record_id
          })
    );
  } catch (err) {
    console.error("Consignment label request failed:", err.message);

    res.status(err.status || 500).json({
      error: err.message || "Failed to request the label",
      ...(err.payload || {})
    });
  }
});

/*
 * NEW - the store opened a label: these pairs count as packed, the same as
 * on the Kickz Caviar dashboard (Ready to Ship: Unpacked / Packed).
 */
app.post("/api/consignment/label-printed", async (req, res) => {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const unitIds = (Array.isArray(req.body?.unit_ids) ? req.body.unit_ids : []).map(asText).filter(Boolean);

    res.json(
      await kickzPost("/api/dashboard/label-printed", {
        seller_record_id: buyer.record_id,
        unit_ids: unitIds
      })
    );
  } catch (err) {
    console.error("Consignment label-printed failed:", err.message);
    res.status(err.status || 500).json({ error: err.message || "Failed to mark printed" });
  }
});

async function consignmentPassthrough(req, res, { path, method = "POST", body }) {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const target = path(encodeURIComponent(req.params.id));

    const payload = { seller_record_id: buyer.record_id, ...(body ? body(req) : {}) };

    if (method === "DELETE") {
      // The delete takes its seller on the query string, not in a body.
      const url = `${KICKZ_PORTAL_BASE_URL}${target}?` +
        new URLSearchParams({ seller_record_id: buyer.record_id }).toString();

      const response = await fetch(url, {
        method: "DELETE",
        headers: { "x-kc-secret": COUNTER_OFFERS_SECRET }
      });

      const data = await response.json().catch(() => ({}));

      return res.status(response.ok ? 200 : response.status).json(data);
    }

    res.json(await kickzPost(target, payload));
  } catch (err) {
    console.error(`Consignment action on ${req.params.id} failed:`, err.message);

    res.status(err.status || 500).json({
      error: err.message || "That did not go through",
      ...(err.payload || {})
    });
  }
}

// A fresh offer you made: change the amount, or take it back.
app.post("/api/consignment/offers/:id/edit", (req, res) =>
  consignmentPassthrough(req, res, {
    path: (id) => `/api/dashboard/wtb-open-offers/${id}/edit`,
    body: (r) => ({
      offer_amount: Number(r.body?.offer_amount),
      vat_type: asText(r.body?.vat_type)
    })
  })
);

app.post("/api/consignment/offers/:id/remove", (req, res) =>
  consignmentPassthrough(req, res, {
    path: (id) => `/api/dashboard/wtb-open-offers/${id}`,
    method: "DELETE"
  })
);

// A round: take their previous price, change yours, or withdraw.
app.post("/api/consignment/offers/:id/accept-previous", (req, res) =>
  consignmentPassthrough(req, res, {
    path: (id) => `/api/dashboard/wtb-counter-offers/${id}/accept-previous`
  })
);

app.post("/api/consignment/offers/:id/edit-counter", (req, res) =>
  consignmentPassthrough(req, res, {
    path: (id) => `/api/dashboard/wtb-counter-offers/${id}/seller-edit`,
    body: (r) => ({ price: Number(r.body?.price) })
  })
);

app.post("/api/consignment/offers/:id/cancel", (req, res) =>
  consignmentPassthrough(req, res, {
    path: (id) => `/api/dashboard/wtb-counter-offers/${id}/cancel`
  })
);

// After a refusal: come back with a different number.
app.post("/api/consignment/offers/:id/retry", (req, res) =>
  consignmentPassthrough(req, res, {
    path: (id) => `/api/dashboard/wtb-counter-offers/${id}/retry-counter`,
    body: (r) => ({ price: Number(r.body?.price) })
  })
);

app.post("/api/consignment/offers/:id/retry-fresh", (req, res) =>
  consignmentPassthrough(req, res, {
    path: (id) => `/api/seller-offers/${id}/edit-after-denial`,
    body: (r) => ({
      offer_amount: Number(r.body?.offer_amount),
      vat_type: asText(r.body?.vat_type),
      previous_denied_amount: r.body?.previous_denied_amount
    })
  })
);

async function consignmentOfferAction(req, res, action, extra) {
  try {
    const buyer = await consignorFor(req, res);
    if (!buyer) return;

    const offerId = encodeURIComponent(req.params.id);

    // A want-to-buy and a store order are answered on different routes, and
    // the row says which it is.
    const isMemberWtb = req.body?.is_member_wtb !== false;

    const path =
      action === "counter"
        ? (isMemberWtb
            ? `/api/dashboard/wtb-counter-offers/${offerId}/seller-counter-mwtb`
            : `/api/counter-offers/${offerId}/seller-counter`)
        : `/api/dashboard/wtb-counter-offers/${offerId}/${action}`;

    res.json(await kickzPost(path, {
      seller_record_id: buyer.record_id,
      ...(extra || {})
    }));
  } catch (err) {
    console.error(`Consignment ${action} failed:`, err.message);

    res.status(err.status || 500).json({
      error: err.message || "That did not go through",
      ...(err.payload || {})
    });
  }
}

app.post("/api/consignment/offers/:id/confirm", async (req, res) => {
  await consignmentOfferAction(req, res, "seller-accept");
});

app.post("/api/consignment/offers/:id/deny", async (req, res) => {
  await consignmentOfferAction(req, res, "seller-deny");
});

app.post("/api/consignment/offers/:id/counter", async (req, res) => {
  const price = Number(req.body?.counter_price);

  if (!Number.isFinite(price) || price <= 0) {
    return res.status(400).json({ error: "Enter a payout to counter with" });
  }

  await consignmentOfferAction(req, res, "counter", { price });
});

// A whole file of want-to-buys, queued rather than posted one at a time.
//
// The rows go to the portal in a single request and a background worker
// posts them. A store can close the tab: the import carries on, resumes
// where it stopped if anything interrupts it, and cannot half-finish
// silently - which is what row-by-row posting from the browser did.
app.post("/api/shop/wtb-csv", async (req, res) => {
  try {
    const merchantId = asText(req.body?.merchant_id);
    const inventoryType = asText(req.body?.inventory_type) || "all";
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant" });
    }

    if (!rows.length) {
      return res.status(400).json({ error: "No rows provided" });
    }

    const merchant = await getCachedMerchant(merchantId);

    if (refuseShopForApiStore(merchant, res)) return;

    const buyer = await getMerchantBuyer(merchant);

    const data = await kickzPost("/api/member-wtb/csv-import", {
      seller_record_id: buyer.record_id,
      seller_id: buyer.seller_id,
      inventory_type: inventoryType,
      created_from: "Lojiq Portal CSV",
      rows
    });

    clearCountsForMerchant(merchantId);
    ordersCache.clear();

    res.json(data);
  } catch (err) {
    console.error("Shop want-to-buy import failed:", err);
    res.status(err.status || 500).json(
      err.payload || { error: "Failed to queue import", details: err.message }
    );
  }
});

// A store that cannot find what it needs says so here, instead of leaving.
// This is the other half of a manual store's intake: Buy and Offer answer
// what we already hold, this one records demand we do not.
app.post("/api/shop/wtb", async (req, res) => {
  try {
    const merchantId = asText(req.body?.merchant_id);
    const inventoryType = asText(req.body?.inventory_type) || "all";

    // Trimmed and squeezed before anything is judged: "37  1/3 " and
    // "37 1/3" are the same size, and a stray space either end is a typo,
    // not a different shoe.
    const sku = asText(req.body?.sku).trim().toUpperCase();
    const size = normalizeWtbSize(req.body?.size);
    // CHANGED - a ceiling is optional here too.
    //
    // Kickz Caviar accepts an open want-to-buy without a maximum: every
    // offer then reaches the store, which negotiates it down itself. This
    // route had its own copy of the old rule, so leaving it would have given
    // members the choice and stores not.
    //
    // Blank and zero stay different things. A missing figure is a decision;
    // a 0 or an unreadable value is a typo and is still refused.
    const rawMaxPrice = req.body?.max_price;
    const hasMaxPrice =
      rawMaxPrice !== null &&
      rawMaxPrice !== undefined &&
      String(rawMaxPrice).trim() !== "";

    const maxPrice = hasMaxPrice ? Number(rawMaxPrice) : null;

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant" });
    }

    if (!/^[A-Z0-9-]+$/.test(sku)) {
      return res.status(400).json({
        error: "A SKU can only contain letters, numbers and hyphens."
      });
    }

    if (!isValidWtbSize(size)) {
      return res.status(400).json({
        error: "A size can only contain letters, numbers, a dot, a slash or a hyphen."
      });
    }

    if (hasMaxPrice && (!Number.isInteger(maxPrice) || maxPrice <= 0)) {
      return res.status(400).json({
        error: "A max price must be a whole number above 0, or left empty."
      });
    }

    const merchant = await getCachedMerchant(merchantId);

    if (refuseShopForApiStore(merchant, res)) return;

    const buyer = await getMerchantBuyer(merchant);

    const data = await kickzPost("/api/member-wtb/open", {
      seller_record_id: buyer.record_id,
      seller_id: buyer.seller_id,
      sku,
      size,
      max_price: maxPrice,
      inventory_type: inventoryType,
      created_from: "Lojiq Portal"
    });

    // The new want to buy has to show up in the orders list straight away,
    // same reason as the Buy and Offer buttons.
    clearCountsForMerchant(merchantId);
    ordersCache.clear();

    res.json(data);
  } catch (err) {
    console.error("Shop want-to-buy failed:", err);
    res.status(err.status || 500).json(
      err.payload || { error: "Failed to place want to buy", details: err.message }
    );
  }
});

app.post("/api/shop/offer", async (req, res) => {
  try {
    const offerPrice = Number(req.body?.offer_price);

    if (!Number.isFinite(offerPrice) || offerPrice <= 0) {
      return res.status(400).json({ error: "Invalid offer price" });
    }

    await handleShopAction(req, res, {
      path: "/api/buying/offers",
      extra: { offer_price: offerPrice }
    });
  } catch (err) {
    console.error("Shop offer failed:", err);

    if (err.status === 409) {
      return res.status(409).json(err.payload || { error: "Out Of Stock" });
    }

    res.status(500).json({ error: "Failed to place offer", details: err.message });
  }
});

async function proxyToKickzPortal(path, body) {
  if (!COUNTER_OFFERS_SECRET) {
    throw new Error("Missing COUNTER_OFFERS_SECRET");
  }

  const response = await fetch(`${KICKZ_PORTAL_BASE_URL}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-kc-secret": COUNTER_OFFERS_SECRET
    },
    body: JSON.stringify(body)
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.error || data.details || "Request to kickz-caviar-portal failed");
  }

  return data;
}

// Genuine open counter round — seller already moved, store responding.

app.post("/api/orders/counter-offers/:id/accept", async (req, res) => {
  try {
    const counterOfferRecordId = asText(req.params.id);
    const merchantId = asText(req.body.merchant_id);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });

    const merchant = await getCachedMerchant(merchantId);
    const data = await proxyToKickzPortal(`/api/counter-offers/${counterOfferRecordId}/store-accept`, {
      store_name: merchant.store_name
    });

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Accept (counter round) failed:", err);
    res.status(500).json({ error: err.message || "Failed to accept offer", details: err.message });
  }
});

app.post("/api/orders/counter-offers/:id/deny", async (req, res) => {
  try {
    const counterOfferRecordId = asText(req.params.id);
    const merchantId = asText(req.body.merchant_id);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });

    const merchant = await getCachedMerchant(merchantId);
    const data = await proxyToKickzPortal(`/api/counter-offers/${counterOfferRecordId}/store-deny`, {
      store_name: merchant.store_name
    });

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Deny (counter round) failed:", err);
    res.status(500).json({ error: err.message || "Failed to deny offer", details: err.message });
  }
});

app.post("/api/orders/counter-offers/:id/counter", async (req, res) => {
  try {
    const counterOfferRecordId = asText(req.params.id);
    const merchantId = asText(req.body.merchant_id);
    const price = Number(req.body.price);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });
    if (!Number.isInteger(price) || price <= 0) {
      return res.status(400).json({ error: "Invalid counter price" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const data = await proxyToKickzPortal(`/api/counter-offers/${counterOfferRecordId}/store-counter`, {
      store_name: merchant.store_name,
      price
    });

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Counter (counter round) failed:", err);
    res.status(500).json({ error: err.message || "Failed to submit counter offer", details: err.message });
  }
});

// NEW — additive only: withdraw the store's own pending counter (a
// Countered-pill item), same thin-proxy pattern as the other actions.
app.post("/api/orders/counter-offers/:id/cancel", async (req, res) => {
  try {
    const counterOfferRecordId = asText(req.params.id);
    const merchantId = asText(req.body.merchant_id);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });

    const merchant = await getCachedMerchant(merchantId);
    const data = await proxyToKickzPortal(`/api/counter-offers/${counterOfferRecordId}/store-cancel`, {
      store_name: merchant.store_name
    });

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Cancel (counter round) failed:", err);
    res.status(500).json({ error: err.message || "Failed to cancel offer", details: err.message });
  }
});

// NEW — additive only: store retries a NEW counter from the Denied
// pill (case B — a seller denied the store's counter). Thin proxy to
// the store-retry-counter endpoint, which validates the new price in
// the store's own visible scale (same band rules as a normal counter).
app.post("/api/orders/counter-offers/:id/retry-counter", async (req, res) => {
  try {
    const counterOfferRecordId = asText(req.params.id);
    const merchantId = asText(req.body.merchant_id);
    const price = Number(req.body.price);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(400).json({ error: "Invalid counter price" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const data = await proxyToKickzPortal(`/api/counter-offers/${counterOfferRecordId}/store-retry-counter`, {
      store_name: merchant.store_name,
      price
    });

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Retry counter failed:", err);
    res.status(500).json({ error: err.message || "Failed to retry counter", details: err.message });
  }
});

// NEW — additive only: store hides a denied FRESH seller offer (case A)
// from the Denied pill. Thin proxy to the fresh-denied hide endpoint.
app.post("/api/orders/fresh-denied/:sellerOfferId/hide", async (req, res) => {
  try {
    const sellerOfferId = asText(req.params.sellerOfferId);
    const merchantId = asText(req.body.merchant_id);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });

    const merchant = await getCachedMerchant(merchantId);
    const data = await proxyToKickzPortal(`/api/counter-offers/fresh-denied/${sellerOfferId}/hide`, {
      store_name: merchant.store_name
    });

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Hide fresh-denied offer failed:", err);
    res.status(500).json({ error: err.message || "Failed to hide offer", details: err.message });
  }
});

// NEW — additive only: edit the store's own pending counter (a
// Countered-pill item), while the seller hasn't responded yet.
app.post("/api/orders/counter-offers/:id/edit", async (req, res) => {
  try {
    const counterOfferRecordId = asText(req.params.id);
    const merchantId = asText(req.body.merchant_id);
    const price = Number(req.body.price);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });
    if (!Number.isInteger(price) || price <= 0) {
      return res.status(400).json({ error: "Invalid price" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const data = await proxyToKickzPortal(`/api/counter-offers/${counterOfferRecordId}/edit`, {
      store_name: merchant.store_name,
      actor: "store",
      price
    });

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Edit (counter round) failed:", err);
    res.status(500).json({ error: err.message || "Failed to edit offer", details: err.message });
  }
});

// NEW — additive only: edit a round-1 (never-yet-answered broadcast)
// counter — keyed by the ORDER, not one specific round, since round 1
// is several sibling rows (one per matching seller) that all need
// updating together. Calls the EXISTING, already-proven
// /api/counter-offers/edit-broadcast — the same endpoint the store-
// side Discord bot's "Edit" button already uses — rather than a
// separate implementation.
app.post("/api/orders/:recordId/edit-round-one", async (req, res) => {
  try {
    const orderRecordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);
    const price = Number(req.body.price);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });
    if (!Number.isInteger(price) || price <= 0) {
      return res.status(400).json({ error: "Invalid price" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const data = await proxyToKickzPortal(`/api/counter-offers/edit-broadcast`, {
      store_name: merchant.store_name,
      order_record_id: orderRecordId,
      price
    });

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Edit (round 1) failed:", err);
    res.status(500).json({ error: err.message || "Failed to edit offer", details: err.message });
  }
});

// Fresh, never-countered offer — no round exists yet.

app.post("/api/orders/:recordId/accept-fresh", async (req, res) => {
  try {
    const orderRecordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);
    const sellerOfferRecordId = asText(req.body.seller_offer_record_id);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });
    if (!sellerOfferRecordId) return res.status(400).json({ error: "Missing seller_offer_record_id" });

    const merchant = await getCachedMerchant(merchantId);

    const created = await proxyToKickzPortal("/api/counter-offers/create-fresh-round", {
      order_record_id: orderRecordId,
      seller_offer_record_id: sellerOfferRecordId,
      store_name: merchant.store_name
    });

    const accepted = await proxyToKickzPortal(`/api/counter-offers/${created.counter_offer_record_id}/store-accept`, {
      store_name: merchant.store_name
    });

    res.json({ ok: true, ...accepted });
  } catch (err) {
    console.error("Accept (fresh offer) failed:", err);
    res.status(500).json({ error: err.message || "Failed to accept offer", details: err.message });
  }
});

app.post("/api/orders/:recordId/deny-fresh", async (req, res) => {
  try {
    const orderRecordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);
    const sellerOfferRecordId = asText(req.body.seller_offer_record_id);

    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });
    if (!sellerOfferRecordId) return res.status(400).json({ error: "Missing seller_offer_record_id" });

    const merchant = await getCachedMerchant(merchantId);

    const data = await proxyToKickzPortal("/api/counter-offers/deny-fresh", {
      order_record_id: orderRecordId,
      seller_offer_record_id: sellerOfferRecordId,
      store_name: merchant.store_name
    });

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("Deny (fresh offer) failed:", err);
    res.status(500).json({ error: err.message || "Failed to deny offer", details: err.message });
  }
});

app.post("/api/orders/:recordId/counter-offer", async (req, res) => {
  try {
    const recordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);
    const storeCounterPrice = Number(req.body.store_counter_price);

    if (!recordId) return res.status(400).json({ error: "Missing recordId" });
    if (!merchantId) return res.status(400).json({ error: "Missing merchant_id" });

    if (!Number.isFinite(storeCounterPrice) || storeCounterPrice <= 0) {
      return res.status(400).json({ error: "Invalid counter offer price" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const order = await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).find(recordId);

    if (displayValue(order.fields["Store Name"]) !== merchant.store_name) {
      return res.status(403).json({ error: "Not allowed for this merchant" });
    }

    if (!COUNTER_OFFERS_SECRET) {
      return res.status(500).json({ error: "Missing COUNTER_OFFERS_SECRET" });
    }

    const response = await fetch(`${KICKZ_PORTAL_BASE_URL}/api/counter-offers/create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-kc-secret": COUNTER_OFFERS_SECRET
      },
      body: JSON.stringify({
        order_record_id: recordId,
        store_counter_price: storeCounterPrice
      })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || data.details || "Failed to create counter offers");
    }

    ordersCache.clear();
    clearCountsForMerchant(merchantId);

    res.json({
      ok: true,
      ...data
    });
  } catch (err) {
    console.error("Counter offer failed:", err);
    res.status(500).json({
      error: "Failed to submit counter offer",
      details: err.message
    });
  }
});

app.post("/api/orders/:recordId/return", async (req, res) => {
  try {
    const recordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);

    const merchant = await getCachedMerchant(merchantId);
    const order = await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).find(recordId);

    if (displayValue(order.fields["Store Name"]) !== merchant.store_name) {
      return res.status(403).json({ error: "Not allowed for this merchant" });
    }

    const response = await fetch(`${RETURN_SERVICE_BASE_URL}/create-return`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        order_record_id: recordId,
        vat_type: displayValue(order.fields["VAT Type"]) || undefined
      })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.details || data.error || "Return creation failed");
    }

    res.json(data);
  } catch (err) {
    res.status(500).json({ error: "Failed to create return", details: err.message });
  }
});

app.get("/api/inventory", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);
    const search = asText(req.query.search).toLowerCase();
    const pageSize = Math.min(Number(req.query.page_size || 20), 50);
    const offset = asText(req.query.offset);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const sellerIds = merchant.seller_ids || [];

    if (!sellerIds.length) {
      return res.json({
        merchant: { id: merchant.id, store_name: merchant.store_name },
        view: "inventory",
        count: 0,
        next_offset: "",
        has_more: false,
        orders: []
      });
    }

    const sellerFormula = `OR(${sellerIds
      .map((sellerId) => `FIND('${escapeFormulaValue(sellerId)}', ARRAYJOIN({Seller Record ID}))`)
      .join(",")})`;

    const airtableUrl = new URL(
      `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent(AIRTABLE_INVENTORY_TABLE)}`
    );

    airtableUrl.searchParams.set("filterByFormula", sellerFormula);
    airtableUrl.searchParams.set("pageSize", String(pageSize));

    if (offset) {
      airtableUrl.searchParams.set("offset", offset);
    }

    const airtableResponse = await fetch(airtableUrl, {
      headers: {
        Authorization: `Bearer ${AIRTABLE_TOKEN}`
      }
    });

    const airtableData = await airtableResponse.json();

    if (!airtableResponse.ok) {
      throw new Error(
        airtableData?.error?.message ||
        airtableData?.error?.type ||
        "Airtable request failed"
      );
    }

    const records = airtableData.records || [];
    const nextOffset = airtableData.offset || "";

    let inventory = records.map((record) => {
      const f = record.fields || {};

      return {
        id: record.id,
        product: displayValue(f["Product Name"]),
        sku: displayValue(f["SKU"]),
        size: displayValue(f["Size"]),
        brand: displayValue(f["Brand"]),
        listed_at: dateValue(f["Created Time"]),
        selling_price: moneyValue(f["Purchase Price"]),
        vat_type: displayValue(f["VAT Type"]),
        status: displayValue(f["Availability Status"])
      };
    });

    if (search) {
      inventory = inventory.filter((item) =>
        Object.values(item).join(" ").toLowerCase().includes(search)
      );
    }

    res.json({
      merchant: { id: merchant.id, store_name: merchant.store_name },
      view: "inventory",
      count: inventory.length,
      next_offset: nextOffset,
      has_more: !!nextOffset,
      orders: inventory
    });
  } catch (err) {
    console.error("Failed to load inventory:", err);

    res.status(500).json({
      error: "Failed to load inventory",
      details: err.message
    });
  }
});

app.post("/api/orders/:recordId/issue", async (req, res) => {
  try {
    const recordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);
    const issueNotes = asText(req.body.issue_notes);

    if (!issueNotes) {
      return res.status(400).json({ error: "Issue notes are required" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const order = await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).find(recordId);

    if (displayValue(order.fields["Store Name"]) !== merchant.store_name) {
      return res.status(403).json({ error: "Not allowed for this merchant" });
    }

    await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).update(recordId, {
      "Issue Status": "Troubled",
      "Issue Notes": issueNotes
    });

    clearCountsForMerchant(merchantId);
    ordersCache.clear();

    res.json({ ok: true });
  } catch (err) {
    console.error("Report issue failed:", err);
  
    res.status(500).json({
      error: "Failed to report issue",
      details: err.message
    });
  }
});

app.post("/api/orders/:recordId/solve-issue", async (req, res) => {
  try {
    const recordId = asText(req.params.recordId);
    const merchantId = asText(req.body.merchant_id);

    const merchant = await getCachedMerchant(merchantId);
    const order = await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).find(recordId);

    if (displayValue(order.fields["Store Name"]) !== merchant.store_name) {
      return res.status(403).json({ error: "Not allowed for this merchant" });
    }

    await airtable(AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE).update(recordId, {
      "Issue Status": "Solved"
    });

    clearCountsForMerchant(merchantId);
    ordersCache.clear();

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to solve issue", details: err.message });
  }
});

app.post("/api/forgot-password", async (req, res) => {
  try {
    const email = asText(req.body.email).toLowerCase();

    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    const records = await airtable(AIRTABLE_MERCHANTS_TABLE)
      .select({
        filterByFormula: `LOWER(TRIM({Portal Email} & '')) = '${escapeFormulaValue(email)}'`,
        maxRecords: 1
      })
      .firstPage();

    // Always answer ok, so nobody can use this to guess email addresses.
    if (!records.length) {
      return res.json({ ok: true });
    }

    const merchant = records[0];

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    await airtable(AIRTABLE_MERCHANTS_TABLE).update(merchant.id, {
      "Password Reset Token": token,
      "Password Reset Expires At": expiresAt
    });

    const resetUrl = `${APP_PUBLIC_BASE_URL}/reset-password?token=${token}`;

    await sgMail.send({
      to: email,
      from: RESET_EMAIL_FROM,
      subject: "Reset your Lojiq Merchant Portal password",
      html: `
        <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111827;">
          <h2>Reset your password</h2>

          <p>Click the button below to reset your Lojiq Merchant Portal password.</p>

          <p>
            <a href="${resetUrl}"
               style="
                 background:#2F80ED;
                 color:white;
                 padding:12px 18px;
                 border-radius:8px;
                 text-decoration:none;
                 font-weight:bold;
                 display:inline-block;
               ">
              Reset password
            </a>
          </p>

          <p>This link expires in 1 hour.</p>

          <p style="color:#6B7280;font-size:13px;">
            If you did not request this, you can ignore this email.
          </p>
        </div>
      `
    });

    res.json({ ok: true });
  } catch (err) {
    console.error("Forgot password failed:", err);

    res.status(500).json({
      error: "Failed to send reset email",
      details: err.message
    });
  }
});

app.post("/api/reset-password", async (req, res) => {
  try {
    const token = asText(req.body.token);
    const password = asText(req.body.password);
    const passwordConfirm = asText(req.body.password_confirm);

    if (!token) {
      return res.status(400).json({ error: "Missing reset token" });
    }

    if (!password || password.length < 8) {
      return res.status(400).json({
        error: "Password must be at least 8 characters"
      });
    }

    if (password !== passwordConfirm) {
      return res.status(400).json({
        error: "Passwords do not match"
      });
    }

    const records = await airtable(AIRTABLE_MERCHANTS_TABLE)
      .select({
        filterByFormula: `{Password Reset Token} = '${escapeFormulaValue(token)}'`,
        maxRecords: 1
      })
      .firstPage();

    if (!records.length) {
      return res.status(400).json({
        error: "Invalid or expired reset link"
      });
    }

    const merchant = records[0];
    const expiresAtRaw = merchant.fields["Password Reset Expires At"];

    if (!expiresAtRaw) {
      return res.status(400).json({
        error: "Invalid or expired reset link"
      });
    }

    const expiresAt = new Date(expiresAtRaw);

    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() < Date.now()) {
      return res.status(400).json({
        error: "Reset link expired"
      });
    }

    await airtable(AIRTABLE_MERCHANTS_TABLE).update(merchant.id, {
      "Portal Password": password,
      "Password Reset Token": "",
      "Password Reset Expires At": null
    });

    res.json({ ok: true });
  } catch (err) {
    console.error("Reset password failed:", err);

    res.status(500).json({
      error: "Failed to reset password",
      details: err.message
    });
  }
});

// =====================================================================
// Paying for two kinds of order in one go
//
// A store's demand reaches us two ways - through its integration, into the
// Unfulfilled Orders Log, or by hand, into Member WTBs - but the money side
// is the same either way: an amount is owed, one Mollie payment settles it,
// and several of them can share that payment.
//
// The two tables carry that idea under different names. Writing the
// differences down once, here, is deliberate: every drift bug this portal
// has had came from the same decision living in two places.
// =====================================================================

const PAYMENT_SOURCES = {
  orders: {
    table: AIRTABLE_UNFULFILLED_ORDERS_LOG_TABLE,
    statusField: "Invoice Status",
    amountFields: ["Invoice Price (VAT Included)"],
    batchLinkField: "Linked Orders",
    numberField: "Shopify Order Number"
  },

  requests: {
    table: AIRTABLE_MEMBER_WTBS_TABLE,
    statusField: "Payment Status",
    // Two, in this order, because KC's own checkout reads them the same
    // way. Invoice Price is a formula and was filled on all eight payable
    // want-to-buys in the base, so the second is insurance rather than a
    // regular case - but a batch that silently totals zero is worse than
    // one that reads a field further down the list.
    amountFields: ["Invoice Price", "Final Buying Price"],
    batchLinkField: "Linked Member WTBs",
    numberField: "Member WTB ID"
  }
};

// From Requested Label onward there is something to pay for: a unit is ours
// and on its way. The same three statuses on both sides.
const PAYABLE_FULFILLMENT_STATUSES = new Set([
  "Requested Label",
  "Ready to Ship",
  "Fulfilled"
]);

// A status that means "not yours to start a payment on", with the sentence
// the store gets to read. Keyed by status so both tables share the wording.
// CHANGED - "Expired" and "Cancelled" no longer block a new attempt.
//
// Both describe what happened to one Mollie payment, not to the order. A
// link that ran out is exactly the case where a store needs a fresh one,
// and blocking it left the buyer unable to pay at all - with no way back
// from the portal. "Failed" was already absent from this list, so a failed
// payment could be retried while an expired one could not.
//
// A genuinely cancelled ORDER is still refused, one check above: its
// Fulfillment Status is not one of the payable ones.
const UNPAYABLE_STATUS_REASONS = {
  "Paid": "One of the selected orders is already paid",
  "Awaiting Payment": "One of the selected orders already has a payment link",
  "Pending Payment": "One of the selected orders already has a payment link"
};

function merchantOwnsPaymentRecord(source, fields, merchant) {
  if (source === "orders") {
    return displayValue(fields["Store Name"]) === merchant.store_name;
  }

  const sellerIds = merchant.seller_ids || [];
  const raw = fields["Buyer Seller Record ID"];
  const buyerIds = (Array.isArray(raw) ? raw : [raw]).map((value) => asText(value));

  return sellerIds.some((sellerId) => buyerIds.includes(sellerId));
}

/*
 * Whether this id is really a row in that table.
 *
 * .find() cannot answer it: an Airtable record id resolves across the whole
 * base, so asking Unfulfilled Orders Log for a Member WTB id hands the want-
 * to-buy straight back. A select scoped to the table only ever returns rows
 * that are actually in it.
 */
async function findRecordInTable(table, recordId) {
  const records = await airtable(table)
    .select({
      filterByFormula: `RECORD_ID() = '${escapeFormulaValue(recordId)}'`,
      maxRecords: 1
    })
    .firstPage()
    .catch(() => []);

  return records[0] || null;
}

// Which of the two tables a record id lives in.
//
// The browser sends plain record ids and this asks the tables rather than
// taking the browser's word for it - a page that could name its own table
// could point a payment at someone else's record.
//
// FIXED - it asked with .find(), which always answered yes. Every want-to-
// buy therefore came back as the first source in the list, an order, and
// was then checked for ownership against "Store Name" - a field it does not
// have. So paying a Member WTB from the portal returned "Not allowed for
// this merchant" while the waiting window sat there saying nothing.
/*
 * The batch a payment belongs to, when the payment cannot say so itself.
 *
 * A payment link accepts no metadata, and a payment created from one
 * carries no reference back to the link. What it does carry is the
 * description, verbatim - measured, not assumed: a link described as
 * "Lojiq TEST-001" produced a payment described as "Lojiq TEST-001".
 *
 * So the batch id goes in the description and comes back out here. It is
 * the one the store already sees on its bank statement, which is why it is
 * the readable "PAYB-000123" rather than a record id.
 */
/*
 * The batch a payment link belongs to.
 *
 * Mollie calls the webhook with the LINK id, not the payment id - measured,
 * after every call came in as "pl_..." and the handler asked /payments for
 * it. We store that id when the link is made, so this is a direct lookup.
 */
/*
 * NEW - a payment link that nobody can pay any more has to be switched off.
 *
 * A Mollie link outlives the payment attempts under it: when one expires the
 * orders go back to unpaid and a new link is made, but the old url still
 * takes money, for an amount that may since have changed. Archiving it makes
 * Mollie refuse it.
 *
 * Best effort by design: the new link is what matters, so a failure here is
 * logged and nothing more.
 */
async function archiveMolliePaymentLink(linkId, why = "") {
  const clean = asText(linkId);

  if (!clean.startsWith("pl_")) return false;

  try {
    await mollieRequest(`/payment-links/${encodeURIComponent(clean)}`, {
      method: "PATCH",
      body: JSON.stringify({ archived: true })
    });

    console.log(`Mollie payment link ${clean} archived${why ? ` (${why})` : ""}`);
    return true;
  } catch (err) {
    console.error(`Mollie payment link ${clean} could not be archived:`, err.message);
    return false;
  }
}

/*
 * The open batches that already cover one of these records: their links are
 * about to be replaced. "Paid" is never in here - a paid batch is history.
 */
async function openBatchesForTargets(targets) {
  const ids = new Set(targets.map((target) => target.id));

  if (!ids.size) return [];

  const records = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
    .select({
      filterByFormula: `AND({Mollie Payment Link ID} != '', {Payment Status} != 'Paid')`,
      fields: [
        "Batch ID",
        "Payment Status",
        "Mollie Payment Link ID",
        ...Object.values(PAYMENT_SOURCES).map((spec) => spec.batchLinkField)
      ],
      pageSize: 100
    })
    .all()
    .catch((err) => {
      console.error("Open payment batches could not be read:", err.message);
      return [];
    });

  return records.filter((record) =>
    Object.values(PAYMENT_SOURCES).some((spec) =>
      (record.fields?.[spec.batchLinkField] || []).some((id) => ids.has(id))
    )
  );
}

async function findPaymentBatchByLinkId(linkId) {
  const clean = asText(linkId);

  if (!clean) return null;

  const records = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
    .select({
      filterByFormula: `{Mollie Payment Link ID} = '${escapeFormulaValue(clean)}'`,
      maxRecords: 1
    })
    .firstPage()
    .catch(() => []);

  return records[0] || null;
}

/*
 * Everything that happens once money has arrived, from either webhook.
 *
 * A payment link knows it was paid but not by which payment - there is no
 * such field on it - so the Mollie payment id is optional here. The batch
 * and the orders are settled either way; that is what the store sees.
 */
async function settlePaidBatch({
  batchRecordId,
  targets,
  molliePaymentId
}) {
  /*
    NEW - a webhook that arrives twice used to settle twice.

    Mollie calls this url again when it is not answered fast enough, and
    both the link webhook and the payment webhook fire for one payment
    link. Every call rewrote "Paid At" and, worse, told Kickz Caviar again
    that the Member WTBs were paid - the seller got his label step handed
    to him a second time.

    A batch that already says Paid is done. Its own record is the memory,
    so a second call costs one read and nothing else.
  */
  const before = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
    .find(batchRecordId)
    .catch(() => null);

  if (asText(before?.fields?.["Payment Status"]) === "Paid" && asText(before?.fields?.["Paid At"])) {
    // One thing may still be worth writing: the payment id, when the first
    // call settled a link that did not know it yet.
    if (asText(molliePaymentId) && !asText(before?.fields?.["Mollie Payment ID"])) {
      await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
        .update(batchRecordId, { "Mollie Payment ID": molliePaymentId })
        .catch((err) => console.error(`Payment batch ${batchRecordId}: payment id not filled in:`, err.message));
    }

    console.log(`Payment batch ${asText(before?.fields?.["Batch ID"]) || batchRecordId} was already settled; ignoring this webhook`);
    return;
  }

  const paidAt = isoNow();

  // Cleared rather than left alone when a link settled this: any id still
  // sitting there is from an earlier attempt that expired, and a record
  // reading "Paid" beside a failed transaction id sends you to the wrong
  // payment when you go looking. MWTB-000402 ended up exactly like that.
  const extra = molliePaymentId
    ? { "Mollie Payment ID": molliePaymentId }
    : { "Mollie Payment ID": "" };

  await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).update(batchRecordId, {
    "Payment Status": "Paid",
    "Paid At": paidAt,
    ...extra
  });

  await setPaymentStatus(targets, "Paid", {
    "Paid At": paidAt,
    ...extra
  });

  ordersCache.clear();
  countsCache.clear();
}

/*
 * External Sales in a Payment Batch (block 5): their EXTD numbers sit in the
 * batch's "External Deal IDs", one per line. Paying the batch marks those
 * deals paid in Supabase through the admin's External Sales store.
 */
function externalDealsOf(batchFields = {}) {
  return String(batchFields["External Deal IDs"] || "")
    .split(/[\s,;]+/)
    .map((value) => value.trim())
    .filter((value) => /^EXTD-\d+$/i.test(value));
}

async function settleExternalDeals(dealIds, molliePaymentId = "") {
  if (!dealIds.length) return [];
  try {
    const settled = await adminPortal.externalSales.settleFromBatch(dealIds, { molliePaymentId });
    if (settled.length) console.log(`External Sales paid through Mollie: ${settled.join(", ")}`);
    return settled;
  } catch (err) {
    // Loud, and a 500 so Mollie calls again: money came in and the deal
    // does not show it yet.
    console.error("External Sales could not be marked paid:", dealIds.join(", "), err.message);
    throw err;
  }
}

async function findPaymentBatchByDescription(description) {
  const match = asText(description).match(/PAYB-\d+/);

  if (!match) return null;

  const records = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
    .select({
      filterByFormula: `{Batch ID} = '${escapeFormulaValue(match[0])}'`,
      maxRecords: 1
    })
    .firstPage()
    .catch(() => []);

  return records[0] || null;
}

async function resolvePaymentRecord(recordId, merchant) {
  for (const source of Object.keys(PAYMENT_SOURCES)) {
    const record = await findRecordInTable(
      PAYMENT_SOURCES[source].table,
      recordId
    );

    if (!record) continue;

    return {
      source,
      record,
      owned: merchantOwnsPaymentRecord(source, record.fields || {}, merchant)
    };
  }

  return null;
}

// What a batch is paying for, as {id, source} pairs. The batch already kept
// the two apart in its own fields, so nothing has to be guessed back.
function batchPaymentTargets(batchFields = {}) {
  return Object.entries(PAYMENT_SOURCES).flatMap(([source, spec]) => {
    const linked = batchFields[spec.batchLinkField];

    return (Array.isArray(linked) ? linked : []).map((id) => ({ id, source }));
  });
}

// One status change, written to whichever field that table calls it. Every
// step of the payment goes through here.
async function setPaymentStatus(targets, status, extraFields = {}) {
  await Promise.all(
    targets.map(({ id, source }) =>
      airtable(PAYMENT_SOURCES[source].table).update(id, {
        [PAYMENT_SOURCES[source].statusField]: status,
        ...extraFields
      })
    )
  );

  if (status === "Paid") await tellKickzMemberWtbsArePaid(targets);
}

/*
 * NEW - the seller on the other end had no way of knowing this happened.
 *
 * A Member WTB sold to a Lojiq store never gets a Mollie link: the store
 * settles several open amounts here in one payment. But the seller's
 * "Request Label" step hangs off Kickz Caviar's Mollie webhook, and that
 * webhook never fires for a payment that was never a Mollie payment.
 *
 * The row was marked Paid above and the seller kept staring at "Waiting for
 * buyer to make the payment", with nothing in either system able to move
 * him along. Found on MWTB-000402, 29-08-2026.
 *
 * Only Member WTBs need this. A store order's fulfilment does not depend on
 * a Kickz-side webhook, so "orders" targets are skipped.
 *
 * Non-blocking on purpose: the payment has succeeded by the time we get
 * here. Failing to notify must never turn a completed payment into an
 * error - it has to be loud in the log and nothing more.
 */
async function tellKickzMemberWtbsArePaid(targets) {
  const memberWtbIds = targets
    .filter((target) => target.source === "requests")
    .map((target) => target.id);

  if (!memberWtbIds.length) return;

  if (!KICKZ_PORTAL_BASE_URL || !COUNTER_OFFERS_SECRET) {
    console.error(
      "Cannot tell Kickz Caviar about paid Member WTBs: missing base url or secret",
      memberWtbIds
    );
    return;
  }

  await Promise.all(
    memberWtbIds.map(async (id) => {
      try {
        const response = await fetch(`${KICKZ_PORTAL_BASE_URL}/api/internal/member-wtb-paid`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-kc-secret": COUNTER_OFFERS_SECRET
          },
          body: JSON.stringify({ member_wtb_record_id: id })
        });

        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
        }

        console.log(`Kickz Caviar notified of paid Member WTB ${id}`);
      } catch (err) {
        console.error(
          `Member WTB ${id} is paid but Kickz Caviar was not told - the seller will not get his label step:`,
          err.message
        );
      }
    })
  );
}

/*
 * NEW - a double click made two batches, each with its own live link.
 *
 * The first click is still reading orders from Airtable when the second one
 * arrives, so neither sees the other's batch and the check on "Awaiting
 * Payment" lets both through. The store then has two urls for one amount and
 * the second batch never gets paid, which leaves it hanging in Finance.
 *
 * The second call waits for the first and gets the same answer back, so the
 * store sees one link and the button behaves as if it clicked once.
 */
const paymentLinkCalls = new Map();

function oneLinkAtATime(keyOf) {
  return async (req, res, next) => {
    const key = keyOf(req);

    if (!key) return next();

    const running = paymentLinkCalls.get(key);

    if (running) {
      const first = await running;

      if (first?.body) return res.status(first.status).json(first.body);

      return res.status(409).json({
        error: "A payment link for these orders is already being made. Refresh the page to see it."
      });
    }

    let done = () => {};
    paymentLinkCalls.set(key, new Promise((resolve) => { done = resolve; }));

    const answer = { status: 200, body: null };
    const setStatus = res.status.bind(res);
    const sendJson = res.json.bind(res);

    res.status = (code) => {
      answer.status = code;
      setStatus(code);
      return res;
    };

    res.json = (body) => {
      answer.body = body;
      return sendJson(body);
    };

    // Released on the way out, whatever happened; a moment later the entry
    // goes, so a click a minute on makes a fresh link as it should.
    res.on("close", () => {
      done(answer.body && answer.status < 400 ? answer : null);
      setTimeout(() => paymentLinkCalls.delete(key), 10_000).unref?.();
    });

    next();
  };
}

const paymentLinkKey = (req) => {
  const merchantId = asText(req.body?.merchant_id);
  const orderIds = Array.isArray(req.body?.order_ids)
    ? [...new Set(req.body.order_ids.map(asText).filter(Boolean))].sort()
    : [];

  return merchantId && orderIds.length ? `${merchantId}|${orderIds.join(",")}` : "";
};

app.post("/api/payments/create-link", oneLinkAtATime(paymentLinkKey), async (req, res) => {
  try {
    const merchantId = asText(req.body.merchant_id);
    const orderIds = Array.isArray(req.body.order_ids)
      ? req.body.order_ids.map(asText).filter(Boolean)
      : [];

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    if (!orderIds.length) {
      return res.status(400).json({ error: "Select at least one order" });
    }

    const merchant = await getCachedMerchant(merchantId);

    const selected = await Promise.all(
      orderIds.map((orderId) => resolvePaymentRecord(orderId, merchant))
    );

    for (const item of selected) {
      if (!item) {
        return res.status(404).json({
          error: "One of the selected orders no longer exists"
        });
      }

      if (!item.owned) {
        return res.status(403).json({ error: "Not allowed for this merchant" });
      }

      const fields = item.record.fields || {};
      const spec = PAYMENT_SOURCES[item.source];

      if (!PAYABLE_FULFILLMENT_STATUSES.has(displayValue(fields["Fulfillment Status"]))) {
        return res.status(400).json({
          error: "Only orders from Requested Label onward can be paid"
        });
      }

      const reason = UNPAYABLE_STATUS_REASONS[displayValue(fields[spec.statusField])];

      if (reason) {
        return res.status(400).json({ error: reason });
      }
    }

    const total = selected.reduce((sum, item) => {
      const fields = item.record.fields || {};

      const amount = PAYMENT_SOURCES[item.source].amountFields
        .map((field) => eurNumber(fields[field]))
        .find((value) => value > 0) || 0;

      return sum + amount;
    }, 0);

    if (total <= 0) {
      return res.status(400).json({ error: "Total amount is invalid" });
    }

    const orderNumbers = selected
      .map((item) => displayValue(item.record.fields[PAYMENT_SOURCES[item.source].numberField]))
      .filter(Boolean);

    const targets = selected.map((item) => ({
      id: item.record.id,
      source: item.source
    }));


    const batchFields = {
      "Store": [merchantId],
      "Order Numbers": orderNumbers.join(", "),
      "Amount": total,
      "Payment Status": "Pending",
      "Payment Provider": "Mollie"
    };

    // Each table has its own link field on the batch, so a payment that
    // covers both kinds stays readable from either side.
    for (const [source, spec] of Object.entries(PAYMENT_SOURCES)) {
      const ids = targets.filter((t) => t.source === source).map((t) => t.id);

      if (ids.length) batchFields[spec.batchLinkField] = ids;
    }

    // A want-to-buy is bought by the store's seller record, and the batch
    // keeps that alongside the store so KC's side can read it too.
    const buyerIds = [
      ...new Set(
        selected
          .filter((item) => item.source === "requests")
          .flatMap((item) => item.record.fields["Buyer Seller ID"] || [])
      )
    ];

    if (buyerIds.length) batchFields["Buyer"] = buyerIds;

    // Anything these orders were payable through before this: switched off,
    // so only the link made below can still take money.
    for (const old of await openBatchesForTargets(targets)) {
      const archived = await archiveMolliePaymentLink(
        old.fields?.["Mollie Payment Link ID"],
        `replaced for ${asText(old.fields?.["Batch ID"]) || old.id}`
      );

      if (!archived) continue;

      await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
        .update(old.id, { "Payment Status": "Cancelled", "Payment Link": "" })
        .catch((err) => console.error(`Old payment batch ${old.id} not cancelled:`, err.message));
    }

    const batch = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).create(batchFields);

    /*
      CHANGED - a payment link, not a payment.

      A payment starts counting down the moment it is created, and until
      the customer picks a method it is short: two of these died inside 72
      minutes. A store that came back later, exactly as the Continue button
      invites it to, found a dead page.

      A payment link does not expire unless told to, and the real payment -
      with its own clock - is created when the customer actually starts. It
      accepts no metadata, hence the batch id in the description; see
      findPaymentBatchByDescription.
    */
    const batchLabel =
      asText(batch.fields?.["Batch ID"]) ||
      asText(
        (await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
          .find(batch.id)
          .catch(() => null))?.fields?.["Batch ID"]
      );

    if (!batchLabel) {
      throw new Error("The payment batch has no Batch ID to identify it by");
    }

    const paymentLink = await mollieRequest("/payment-links", {
      method: "POST",
      body: JSON.stringify({
        amount: {
          currency: "EUR",
          value: mollieAmount(total)
        },
        description: `Lojiq ${batchLabel}`,
        redirectUrl: `${MOLLIE_REDIRECT_URL}?batch=${encodeURIComponent(batch.id)}`,
        webhookUrl: MOLLIE_WEBHOOK_URL
      })
    });

    const paymentUrl = paymentLink?._links?.paymentLink?.href || "";

    if (!paymentUrl) {
      throw new Error("Mollie did not return a payment link URL");
    }

    // "Mollie Payment ID" stays empty until a real payment exists; the
    // webhook fills it in then.
    await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).update(batch.id, {
      "Payment Status": "Awaiting Payment",
      "Payment Link": paymentUrl,
      "Mollie Payment Link ID": paymentLink.id
    });

    await setPaymentStatus(targets, "Awaiting Payment", {
      "Payment Link": paymentUrl,
      "Payment Batches": [batch.id]
    });

    ordersCache.clear();
    clearCountsForMerchant(merchantId);

    res.json({
      ok: true,
      payment_url: paymentUrl,
      mollie_payment_link_id: paymentLink.id,
      batch_id: batchLabel,
      batch_record_id: batch.id,
      total
    });
  } catch (err) {
    console.error("Create Mollie payment failed:", err);

    res.status(500).json({
      error: "Failed to create payment link",
      details: err.message
    });
  }
});

app.get("/api/payment-batches/open", async (req, res) => {
  try {
    const merchantId = asText(req.query.merchant_id);

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const records = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
      .select({
        filterByFormula: `OR(
          {Payment Status} = 'Awaiting Payment',
          {Payment Status} = 'Pending Payment'
        )`,
        sort: [{ field: "Created At", direction: "desc" }],
        maxRecords: 50
      })
      .firstPage();

    const batches = records
      .filter((record) => linkedRecordIncludes(record.fields["Store"], merchantId))
      .map(normalizePaymentBatch);

    res.json({
      ok: true,
      batches
    });
  } catch (err) {
    console.error("Failed to load open payment batches:", err);

    res.status(500).json({
      error: "Failed to load open payment batches",
      details: err.message
    });
  }
});

app.post("/api/payment-batches/:batchId/mark-pending", async (req, res) => {
  try {
    const batchId = asText(req.params.batchId);

    if (!batchId) {
      return res.status(400).json({ error: "Missing batchId" });
    }

    const batch = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).find(batchId);
    const f = batch.fields || {};
    const status = displayValue(f["Payment Status"]);

    if (status === "Paid" || status === "Pending Payment") {
      return res.json({
        ok: true,
        batch: normalizePaymentBatch(batch)
      });
    }

    if (status !== "Awaiting Payment") {
      return res.json({
        ok: true,
        batch: normalizePaymentBatch(batch)
      });
    }

    const updatedBatch = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).update(batch.id, {
      "Payment Status": "Pending Payment"
    });

    await setPaymentStatus(batchPaymentTargets(f), "Pending Payment");

    ordersCache.clear();
    countsCache.clear();

    res.json({
      ok: true,
      batch: normalizePaymentBatch(updatedBatch)
    });
  } catch (err) {
    console.error("Mark payment pending failed:", err);

    res.status(500).json({
      error: "Failed to mark payment pending",
      details: err.message
    });
  }
});

app.get("/api/payment-batches/:batchId", async (req, res) => {
  try {
    const batchId = asText(req.params.batchId);

    if (!batchId) {
      return res.status(400).json({ error: "Missing batchId" });
    }

    const batch = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).find(batchId);

    res.json({
      ok: true,
      batch: normalizePaymentBatch(batch)
    });
  } catch (err) {
    console.error("Failed to load payment batch:", err);

    res.status(500).json({
      error: "Failed to load payment batch",
      details: err.message
    });
  }
});

app.post("/api/payment-batches/:batchId/cancel", async (req, res) => {
  try {
    const batchId = asText(req.params.batchId);
    const merchantId = asText(req.body.merchant_id);

    if (!batchId) {
      return res.status(400).json({ error: "Missing batchId" });
    }

    if (!merchantId) {
      return res.status(400).json({ error: "Missing merchant_id" });
    }

    const merchant = await getCachedMerchant(merchantId);
    const batch = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).find(batchId);
    const f = batch.fields || {};

    const paymentStatus = displayValue(f["Payment Status"]);
    if (!linkedRecordIncludes(f["Store"], merchantId)) {
      return res.status(403).json({ error: "Not allowed for this merchant" });
    }

    if (paymentStatus !== "Awaiting Payment") {
      return res.status(400).json({
        error: "Only Awaiting Payment batches can be cancelled"
      });
    }

    await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).update(batch.id, {
      "Payment Status": "Cancelled"
    });

    await setPaymentStatus(batchPaymentTargets(f), "Pending");

    ordersCache.clear();
    countsCache.clear();

    res.json({
      ok: true,
      batch_id: batch.id
    });
  } catch (err) {
    console.error("Cancel payment batch failed:", err);

    res.status(500).json({
      error: "Failed to cancel payment batch",
      details: err.message
    });
  }
});

app.post("/api/mollie/webhook", async (req, res) => {
  try {
    const paymentId = asText(req.body.id);

    if (!paymentId) {
      return res.status(400).send("Missing payment id");
    }

    /*
      A payment link reports under its own id.

      Mollie calls this url for both kinds and the payload is a snapshot
      of whichever entity changed, so "pl_..." arrives here just as much
      as "tr_...". Asking /payments for a link id fails - it did, in a
      loop, because a 500 tells Mollie to try again.

      A link carries no status, only paidAt. Anything else it might
      report - a customer who started and walked away - needs no action:
      the link stays open and they can come back to it.
    */
    if (paymentId.startsWith("pl_")) {
      const link = await mollieRequest(
        `/payment-links/${encodeURIComponent(paymentId)}`
      );

      const linkBatch = await findPaymentBatchByLinkId(paymentId);

      if (!linkBatch) {
        console.error("Mollie payment link webhook: no batch for", paymentId);
        return res.status(200).send("ok");
      }

      if (!link?.paidAt) {
        console.log(`Payment link ${paymentId} changed but is not paid yet`);
        return res.status(200).send("ok");
      }

      const linkTargets = batchPaymentTargets(linkBatch.fields || {});
      const linkExternalDeals = externalDealsOf(linkBatch.fields || {});

      if (!linkTargets.length && !linkExternalDeals.length) {
        console.error("Mollie payment link webhook found nothing to settle:", paymentId);
        return res.status(200).send("ok");
      }

      // The payment that paid the link, so the batch can be found in the
      // settlement later. Best-effort: the settlement sync also finds a
      // batch by its link, so nothing is lost when this lookup fails.
      const linkPayments = await mollieRequest(
        `/payment-links/${encodeURIComponent(paymentId)}/payments?limit=50`
      ).catch((err) => {
        console.error(`Payment link ${paymentId}: its payments could not be read:`, err.message);
        return null;
      });

      const paidPayment = (linkPayments?._embedded?.payments || [])
        .find((payment) => payment?.status === "paid");

      await settlePaidBatch({
        batchRecordId: linkBatch.id,
        targets: linkTargets,
        molliePaymentId: asText(paidPayment?.id) || undefined
      });

      await settleExternalDeals(linkExternalDeals, asText(paidPayment?.id));

      console.log(
        `Payment link ${paymentId} paid: settled ${linkTargets.length} record(s)`
      );

      return res.status(200).send("ok");
    }

    const payment = await mollieRequest(`/payments/${encodeURIComponent(paymentId)}`);

    const metadata = payment.metadata || {};

    // Metadata first: payments created before the switch to payment links
    // still carry it, and they have to keep working. Everything new comes
    // in through the description.
    let batchRecordId = asText(metadata.batch_record_id);

    if (!batchRecordId) {
      const fromDescription = await findPaymentBatchByDescription(payment.description);

      batchRecordId = fromDescription ? fromDescription.id : "";
    }

    if (!batchRecordId) {
      console.error(
        "Mollie webhook could not place this payment:",
        paymentId,
        payment.description,
        metadata
      );

      return res.status(200).send("ok");
    }

    // CHANGED - what a payment covers is read from the batch rather than
    // from the metadata, because the batch keeps the two kinds of order
    // apart in its own link fields and the metadata never could.
    //
    // The fallback is for payments that were already in flight when this
    // changed: those carry only order ids, and all of them were orders.
    const batchRecord = await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE)
      .find(batchRecordId)
      .catch(() => null);

    const targets = batchRecord
      ? batchPaymentTargets(batchRecord.fields || {})
      : (Array.isArray(metadata.order_ids) ? metadata.order_ids : []).map((id) => ({
          id,
          source: "orders"
        }));

    const externalDeals = batchRecord ? externalDealsOf(batchRecord.fields || {}) : [];

    if (!targets.length && !externalDeals.length) {
      console.error("Mollie webhook found nothing to settle:", paymentId, batchRecordId);
      return res.status(200).send("ok");
    }

    /*
      NEW - a batch that is paid stays paid.

      Mollie does not promise its calls arrive in order, and it calls again
      when an answer is slow. A "pending" for a payment that had already been
      settled came in after the "paid" and put PAYB-000140 and PAYB-000149
      back on Pending Payment - Paid At still filled in, the money in a
      payout, the Snrkickz orders reading unpaid. A late "failed" from an
      earlier attempt on the same link would have done worse: cancelled the
      batch and archived the link.

      Only "paid" can still do anything here, and settlePaidBatch already
      ignores a batch it settled before.
    */
    if (
      payment.status !== "paid" &&
      asText(batchRecord?.fields?.["Payment Status"]) === "Paid"
    ) {
      console.log(
        `Mollie ${payment.id} came back ${payment.status} for ${asText(batchRecord?.fields?.["Batch ID"]) || batchRecordId}, ` +
          "which is already paid; ignoring it"
      );
      return res.status(200).send("ok");
    }

    if (payment.status === "pending") {
      await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).update(batchRecordId, {
        "Payment Status": "Pending Payment",
        "Mollie Payment ID": payment.id
      });
    
      await setPaymentStatus(targets, "Pending Payment", {
        "Mollie Payment ID": payment.id
      });
    
      ordersCache.clear();
      countsCache.clear();
    
      return res.status(200).send("ok");
    }
    
    /*
      CHANGED - only "pending" and "paid" were ever written back.

      Everything else fell through this return and changed nothing, so a
      payment that expired, was cancelled or failed left every order it
      covered sitting on "Pending Payment" - the status that means a link
      is still out there. The portal then refused a new one, correctly, and
      the buyer had no way to pay at all. MWTB-000402 sat like that: the
      Mollie payment expired within 72 minutes, the record never heard.

      The link is cleared with it. Keeping a dead url around only invites
      someone to open it.
    */
    const TERMINAL_MOLLIE_STATUSES = {
      expired: "Expired",
      canceled: "Cancelled",
      cancelled: "Cancelled",
      failed: "Failed"
    };

    const terminalStatus = TERMINAL_MOLLIE_STATUSES[payment.status];

    // A payment link for an External Sale stays payable when one attempt
    // expires or fails: nothing to write for those.
    if (terminalStatus && !targets.length) {
      console.log(`Mollie ${payment.id} came back ${payment.status} for ${externalDeals.join(", ")}; the link stays open`);
      return res.status(200).send("ok");
    }

    if (terminalStatus) {
      // The link this payment came from is cleared off the orders, so the
      // store makes a new one; the old url must not still take money.
      await archiveMolliePaymentLink(
        asText(batchRecord?.fields?.["Mollie Payment Link ID"]),
        `payment ${payment.status}`
      );

      /*
        NEW - "Failed" is not one of the batch's Payment Status options.

        Unfulfilled Orders Log and Member WTBs both have it, Payment Batches
        does not, so a failed payment made Airtable refuse the whole update
        and the webhook answered 500 - which has Mollie call again, forever,
        with the orders left on "Pending Payment".

        Second try with "Cancelled", which the field does have. Add "Failed"
        to that field and this falls away by itself.
      */
      await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).update(batchRecordId, {
        "Payment Status": terminalStatus,
        "Mollie Payment ID": payment.id
      }).catch(async (err) => {
        console.error(`Payment batch ${batchRecordId} could not be set to ${terminalStatus}:`, err.message);

        await airtable(AIRTABLE_PAYMENT_BATCHES_TABLE).update(batchRecordId, {
          "Payment Status": "Cancelled",
          "Mollie Payment ID": payment.id
        });
      });

      await setPaymentStatus(targets, terminalStatus, {
        "Mollie Payment ID": payment.id,
        "Payment Link": ""
      });

      ordersCache.clear();
      countsCache.clear();

      console.log(
        `Mollie ${payment.id} came back ${payment.status}: ` +
          `${targets.length} record(s) set to ${terminalStatus}`
      );

      return res.status(200).send("ok");
    }

    if (payment.status !== "paid") {
      return res.status(200).send("ok");
    }
    
    await settlePaidBatch({
      batchRecordId,
      targets,
      molliePaymentId: payment.id
    });

    await settleExternalDeals(externalDeals, payment.id);

    res.status(200).send("ok");
  } catch (err) {
    console.error("Mollie webhook failed:", err);
    res.status(500).send("webhook failed");
  }
});

// --------------------------------------------------
// MOLLIE SETTLEMENT PREVIEW
// Read-only: this endpoint does not update Airtable.
// --------------------------------------------------

app.get(
  "/api/admin/mollie/settlements/preview",
  requireAdminSyncSecret,
  async (_req, res) => {
    try {
      const batchIndex = await loadPaymentBatchIndex();

      const settlementsData = await mollieReportingRequest(
        "/settlements?limit=50"
      );

      const completedSettlements = mollieEmbeddedItems(
        settlementsData,
        "settlements"
      );

      let nextSettlement = null;
      let nextSettlementError = "";

      try {
        nextSettlement = await mollieReportingRequest(
          "/settlements/next"
        );
      } catch (err) {
        if (err.statusCode === 404) {
          nextSettlement = null;
        } else {
          nextSettlementError = err.message;
        }
      }

      const uniqueSettlements = new Map();

      for (const settlement of completedSettlements) {
        if (settlement?.id) {
          uniqueSettlements.set(settlement.id, settlement);
        }
      }

      if (nextSettlement?.id) {
        uniqueSettlements.set(
          nextSettlement.id,
          nextSettlement
        );
      }

      const previewSettlements = [];

      for (const settlement of uniqueSettlements.values()) {
        const normalized =
          normalizeSettlementPreview(settlement);

        let payments = [];
        let paymentsError = "";

        try {
          payments = await listAllSettlementPayments(
            normalized.id
          );
        } catch (err) {
          paymentsError = err.message;
        }

        const paymentRows = payments.map((payment) => {
          const paymentId = asText(payment?.id);
          const matchedBatch =
            batchIndex.get(paymentId) || null;

          return {
            mollie_payment_id: paymentId,
            description: asText(payment?.description),
            payment_status: asText(payment?.status),
            method: asText(payment?.method),
            amount: amountNumber(payment?.amount),
            settlement_amount: amountNumber(
              payment?.settlementAmount
            ),
            paid_at: firstMollieDate(
              payment?.paidAt,
              payment?.createdAt
            ),
            matched: !!matchedBatch,
            matched_batch: matchedBatch
          };
        });

        const grossPaymentsAmount = paymentRows.reduce(
          (sum, payment) => sum + payment.amount,
          0
        );

        const settlementPaymentsAmount = paymentRows.reduce(
          (sum, payment) =>
            sum +
            (
              payment.settlement_amount ||
              payment.amount
            ),
          0
        );

        previewSettlements.push({
          ...normalized,
          payment_count: paymentRows.length,
          matched_payment_count: paymentRows.filter(
            (payment) => payment.matched
          ).length,
          unmatched_payment_count: paymentRows.filter(
            (payment) => !payment.matched
          ).length,
          gross_payments_amount:
            Math.round(grossPaymentsAmount * 100) / 100,
          settlement_payments_amount:
            Math.round(settlementPaymentsAmount * 100) / 100,
          payments_error: paymentsError,
          payments: paymentRows,
          raw_settlement: settlement
        });
      }

      previewSettlements.sort((a, b) => {
        const aDate = new Date(
          a.payout_date ||
          a.settled_at ||
          a.created_at ||
          0
        ).getTime();

        const bDate = new Date(
          b.payout_date ||
          b.settled_at ||
          b.created_at ||
          0
        ).getTime();

        return bDate - aDate;
      });

      const unmatchedPayments =
        previewSettlements.flatMap((settlement) =>
          settlement.payments
            .filter((payment) => !payment.matched)
            .map((payment) => ({
              settlement_id: settlement.id,
              ...payment
            }))
        );

      res.json({
        ok: true,
        read_only: true,
        generated_at: isoNow(),
        completed_settlement_count:
          completedSettlements.length,
        next_settlement_found: !!nextSettlement,
        next_settlement_error: nextSettlementError,
        total_unique_settlements:
          previewSettlements.length,
        matched_payment_count:
          previewSettlements.reduce(
            (sum, settlement) =>
              sum + settlement.matched_payment_count,
            0
          ),
        unmatched_payment_count:
          unmatchedPayments.length,
        unmatched_payments: unmatchedPayments,
        settlements: previewSettlements
      });
    } catch (err) {
      console.error(
        "Mollie settlement preview failed:",
        err
      );

      res.status(500).json({
        error: "Failed to preview Mollie settlements",
        details: err.message,
        mollie_response: err.mollieResponse || null
      });
    }
  }
);

// --------------------------------------------------
// MOLLIE SETTLEMENT SYNC
// Writes settlement information to Payment Batches.
// --------------------------------------------------

async function performMollieSettlementSync() {
  const settlementsData = await mollieReportingRequest(
    "/settlements?limit=250"
  );

  const settlements = mollieEmbeddedItems(
    settlementsData,
    "settlements"
  ).filter((settlement) => {
    const settlementId = asText(settlement?.id);

    return settlementId && settlementId !== "next";
  });

  const batchIndex = await loadPaymentBatchIndex();
  const updatesByBatchRecordId = new Map();

  const settlementResults = [];
  const unmatchedPayments = [];
  const amountWarnings = [];
  const settlementErrors = [];
  let skippedBatchCount = 0;

  for (const settlement of settlements) {
    const settlementId = asText(settlement?.id);

    try {
      const payments = await listAllSettlementPayments(
        settlementId
      );

      const financials =
        getSettlementFinancialSummary(settlement);

      const settlementStatus = mapSettlementStatus(
        settlement?.status
      );

      const settlementDate = firstMollieDate(
        settlement?.settledAt,
        settlement?.createdAt
      );

      const payoutDate =
        settlementStatus === "Paid"
          ? firstMollieDate(
              settlement?.paidOutAt,
              settlement?.settledAt
            )
          : "";

      const syncedAt = isoNow();
      let matchedCount = 0;

      for (const payment of payments) {
        const paymentId = asText(payment?.id);
        const { batch: matchedBatch } =
          findBatchForSettlementPayment(batchIndex, payment);

        if (!matchedBatch) {
          unmatchedPayments.push({
            settlement_id: settlementId,
            mollie_payment_id: paymentId,
            description: asText(payment?.description),
            amount: amountNumber(payment?.amount)
          });

          continue;
        }

        // The batch did not know its payment yet: it does now.
        const missingPaymentId =
          matchedBatch.mollie_payment_id !== paymentId;

        const alreadyFullySynced =
          !missingPaymentId &&
          matchedBatch.current_settlement_id ===
            settlementId &&
          matchedBatch.current_settlement_status ===
            settlementStatus &&
          matchedBatch.current_settlement_reference ===
            asText(settlement?.reference) &&
          !!matchedBatch.settlement_synced_at;

        if (
          alreadyFullySynced &&
          settlementStatus === "Paid"
        ) {
          skippedBatchCount += 1;
          continue;
        }

        matchedCount += 1;

        const paymentAmount = amountNumber(
          payment?.amount
        );

        const batchAmount = Number(
          matchedBatch.amount || 0
        );

        if (
          Math.abs(paymentAmount - batchAmount) > 0.01
        ) {
          amountWarnings.push({
            settlement_id: settlementId,
            mollie_payment_id: paymentId,
            batch_record_id: matchedBatch.record_id,
            batch_id: matchedBatch.batch_id,
            payment_amount: paymentAmount,
            batch_amount: batchAmount
          });
        }

        const fields = {
          "Settlement ID": settlementId,
          "Settlement Reference":
            asText(settlement?.reference),
          "Settlement Status": settlementStatus,
          "Settlement Gross Amount":
            financials.grossAmount,
          "Settlement Fee":
            financials.feeAmount,
          "Settlement Net Amount":
            financials.netAmount,
          "Settlement Invoice Reference":
            financials.invoiceReference,
          "Mollie Settlement Synced At":
            syncedAt
        };

        if (missingPaymentId) {
          fields["Mollie Payment ID"] = paymentId;
        }

        if (settlementDate) {
          fields["Settlement Date"] = settlementDate;
        }

        if (payoutDate) {
          fields["Settlement Payout Date"] =
            payoutDate;
        }

        updatesByBatchRecordId.set(
          matchedBatch.record_id,
          {
            id: matchedBatch.record_id,
            fields
          }
        );
      }

      settlementResults.push({
        settlement_id: settlementId,
        settlement_reference:
          asText(settlement?.reference),
        mollie_status:
          asText(settlement?.status),
        airtable_status: settlementStatus,
        payment_count: payments.length,
        matched_payment_count: matchedCount,
        unmatched_payment_count:
          payments.length -
          matchedCount -
          payments.filter((payment) => {
            const { batch: matchedBatch } =
              findBatchForSettlementPayment(batchIndex, payment);

            return (
              matchedBatch &&
              matchedBatch.mollie_payment_id === asText(payment?.id) &&
              matchedBatch.current_settlement_id ===
                settlementId &&
              matchedBatch.current_settlement_status ===
                settlementStatus &&
              matchedBatch.current_settlement_reference ===
                asText(settlement?.reference) &&
              !!matchedBatch.settlement_synced_at &&
              settlementStatus === "Paid"
            );
          }).length,
        gross_amount: financials.grossAmount,
        fee_amount: financials.feeAmount,
        net_amount: financials.netAmount,
        invoice_reference:
          financials.invoiceReference,
        settlement_date: settlementDate,
        payout_date: payoutDate
      });
    } catch (err) {
      settlementErrors.push({
        settlement_id: settlementId,
        error: err.message
      });
    }
  }

  const updates = Array.from(
    updatesByBatchRecordId.values()
  );

  const updateChunks = chunkArray(updates, 10);

  for (const chunk of updateChunks) {
    await airtable(
      AIRTABLE_PAYMENT_BATCHES_TABLE
    ).update(chunk);
  }

  return {
    ok: true,
    written: true,
    synced_at: isoNow(),
    settlement_count: settlements.length,
    processed_settlement_count:
      settlementResults.length,
    failed_settlement_count:
      settlementErrors.length,
    updated_batch_count: updates.length,
    skipped_batch_count: skippedBatchCount,
    unmatched_payment_count:
      unmatchedPayments.length,
    amount_warning_count:
      amountWarnings.length,
    settlements: settlementResults,
    unmatched_payments: unmatchedPayments,
    amount_warnings: amountWarnings,
    settlement_errors: settlementErrors
  };
}

app.post(
  "/api/admin/mollie/settlements/sync",
  requireAdminSyncSecret,
  async (req, res) => {
    try {
      if (req.body?.confirm !== true) {
        return res.status(400).json({
          error: "Confirmation required",
          details:
            "Send JSON body: { \"confirm\": true }"
        });
      }

      const result =
        await performMollieSettlementSync();

      res.json(result);
    } catch (err) {
      console.error(
        "Mollie settlement sync failed:",
        err
      );

      res.status(500).json({
        error:
          "Failed to sync Mollie settlements",
        details: err.message,
        mollie_response:
          err.mollieResponse || null
      });
    }
  }
);

cron.schedule(
  "0 15 * * *",
  async () => {
    console.log(
      "Starting scheduled Mollie settlement sync..."
    );

    try {
      const result =
        await performMollieSettlementSync();

      console.log(
        "Scheduled Mollie settlement sync completed:",
        JSON.stringify({
          updated_batch_count:
            result.updated_batch_count,
          skipped_batch_count:
            result.skipped_batch_count,
          unmatched_payment_count:
            result.unmatched_payment_count,
          amount_warning_count:
            result.amount_warning_count,
          failed_settlement_count:
            result.failed_settlement_count
        })
      );
    } catch (err) {
      console.error(
        "Scheduled Mollie settlement sync failed:",
        err
      );
    }
  },
  {
    timezone: "Europe/Amsterdam",
    noOverlap: true
  }
);

app.listen(PORT, () => {
  console.log(`Lojiq Merchant Portal running on port ${PORT}`);
});
