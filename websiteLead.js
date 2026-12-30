import express from "express";
import { growthReport } from "./growthReport.js";

/*
 * The "Book a call" form and the calculator on lojiq.io.
 *
 * The website is static files, so it cannot send mail itself. It posts here
 * and the request goes to Lojiq's own inbox; nothing is stored. The visitor
 * gets one confirmation with fixed text, at most twice an hour per address.
 * The calculator mails the visitor their result as a PDF, made here from numbers.
 */

const FIELDS = { name: 120, email: 200, phone: 40, company: 250, storeUrl: 250, message: 4000 };
const HOUR = 60 * 60 * 1000;

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

const oneLine = (value) => value.replace(/[\r\n\t]+/g, " ").trim();

export function readLead(body) {
  const lead = {};

  for (const [field, max] of Object.entries(FIELDS)) {
    const value = body?.[field] ?? "";
    if (typeof value !== "string" || value.length > max) return { error: `Please check the field "${field}".` };
    lead[field] = field === "message" ? value.trim() : oneLine(value);
  }

  if (!lead.name || !lead.company) return { error: "Please fill in your name and your store." };
  if (!EMAIL.test(lead.email)) return { error: "Please check your email address." };

  return { lead };
}

// The setting may be written as "Lojiq <noreply@example.com>"; SendGrid's API wants the bare address.
export function mailAddress(value) {
  const text = String(value || "").trim().replace(/^["']|["']$/g, "");
  return (text.match(/<([^<>]+)>/)?.[1] ?? text).trim();
}

const escapeHtml = (value) =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Inline styles and tables only: that is what mail programs understand.
function mailShell({ title, body, footer }) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="margin:0;padding:0;background:#F3F5F9;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3F5F9;">
    <tr><td align="center" style="padding:24px 12px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFFFF;border-radius:14px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">
        <tr><td style="background:#0B0F1A;padding:22px 28px;">
          <img src="https://portal.lojiq.io/logo.png" width="121" height="42" alt="Lojiq" style="display:block;border:0;color:#FFFFFF;font-size:22px;font-weight:700;">
        </td></tr>
        <tr><td style="padding:28px;">
${body}        </td></tr>
        <tr><td style="padding:16px 28px;border-top:1px solid #E8EBF2;color:#98A2B3;font-size:12px;line-height:1.5;">${footer}</td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export function leadHtml(lead) {
  const reply = `mailto:${encodeURIComponent(lead.email)}?subject=${encodeURIComponent("Your call with Lojiq")}`;
  const row = (label, value) => `
          <tr>
            <td style="padding:12px 0;border-bottom:1px solid #E8EBF2;color:#667085;font-size:14px;width:76px;vertical-align:top;">${label}</td>
            <td style="padding:12px 0;border-bottom:1px solid #E8EBF2;color:#101828;font-size:15px;font-weight:600;word-break:break-word;">${value}</td>
          </tr>`;

  return mailShell({ title: "New call request", footer: "Sent through the contact form on lojiq.io", body: `          <h1 style="margin:0 0 6px;color:#101828;font-size:22px;line-height:1.3;">New call request</h1>
          <p style="margin:0 0 16px;color:#667085;font-size:15px;line-height:1.5;">Someone wants to talk about their store.</p>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${row("Store", escapeHtml(lead.company))}${lead.storeUrl ? row("Website", escapeHtml(lead.storeUrl)) : ""}${row("Name", escapeHtml(lead.name))}${row("Email", `<a href="${reply}" style="color:#3B6FF5;text-decoration:none;">${escapeHtml(lead.email)}</a>`)}${lead.phone ? row("Phone", escapeHtml(lead.phone)) : ""}
          </table>
          <p style="margin:20px 0 8px;color:#667085;font-size:14px;">Message</p>
          <div style="background:#F6F8FC;border-radius:10px;padding:16px;color:#101828;font-size:15px;line-height:1.6;word-break:break-word;">${escapeHtml(lead.message || "No message left.").replace(/\r?\n/g, "<br>")}</div>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:24px;"><tr>
            <td style="background:#3B6FF5;border-radius:10px;"><a href="${reply}" style="display:inline-block;padding:13px 22px;color:#FFFFFF;font-size:15px;font-weight:700;text-decoration:none;">Reply by email</a></td>
          </tr></table>
` });
}

/*
 * What the visitor gets. Fixed text only: nothing typed into the form may end
 * up in it, or strangers could use the form to mail their own words to others.
 */
export const CONFIRMATION = {
  subject: "We received your request",
  text: [
    "Thanks for your interest in Lojiq.",
    "",
    "We received your request and will contact you soon to plan a call.",
    "Want to add something in the meantime? Just reply to this email.",
    "",
    "Team Lojiq",
    "https://lojiq.io",
    "",
    "You get this email because this address was filled in on lojiq.io. Wasn't that you? Then you can ignore it."
  ].join("\n"),
  html: mailShell({
    title: "We received your request",
    footer: "You get this email because this address was filled in on lojiq.io. Wasn't that you? Then you can ignore it.",
    body: `          <h1 style="margin:0 0 14px;color:#101828;font-size:22px;line-height:1.3;">We received your request</h1>
          <p style="margin:0 0 14px;color:#344054;font-size:16px;line-height:1.6;">Thanks for your interest in Lojiq. We will contact you soon to plan a call.</p>
          <p style="margin:0 0 22px;color:#344054;font-size:16px;line-height:1.6;">Want to add something in the meantime? Just reply to this email.</p>
          <p style="margin:0;color:#101828;font-size:16px;line-height:1.6;font-weight:600;">Team Lojiq</p>
`
  })
};

/*
 * The calculator. The sum is only here; the website checks the same limits in
 * its sliders (src/components/Calculator.tsx). GROWTH is an assumption, STOCK
 * was measured on 30 December 2026.
 */
const GROWTH = 0.1;
const HOUR_VALUE = 20; // Euros an hour of the store's time is worth, an estimate
const STOCK = { value: 43_000, models: 44, catalogue: 9_700 };
const LIMITS = { orders: [0, 2000], value: [50, 500], margin: [1, 50], sourced: [0, 100], minutes: [5, 90] };

export function readCalculation(body) {
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  if (email.length > FIELDS.email || !EMAIL.test(email)) return { error: "Please check your email address." };

  const input = {};
  for (const [field, [min, max]] of Object.entries(LIMITS)) {
    const value = body[field];
    if (typeof value !== "number" || !(value >= min && value <= max)) return { error: "Please check your numbers." };
    input[field] = value;
  }

  return { email, input, news: body.news === true };
}

export function calculate({ orders, value, margin, sourced, minutes }) {
  const revenue = orders * GROWTH * value;
  const profit = revenue * (margin / 100);
  const hours = (orders * (sourced / 100) * minutes) / 60;
  return { revenue, profit, hours };
}

const number = (n) => Math.round(n).toLocaleString("en-US");
const euro = (n) => `€${number(n)}`;

const inputRows = (input) => [
  ["Monthly orders", number(input.orders)],
  ["Average order value", euro(input.value)],
  ["Average profit margin", `${number(input.margin)}%`],
  ["Orders you need to source", `${number(input.sourced)}%`],
  ["Time spent on each sourced pair", `${number(input.minutes)} min`]
];

const yearRows = (result) => [
  ["Potential extra gross profit", euro(result.profit * 12)],
  ["Potential time savings", `${number(result.hours * 12)} hours`]
];

const timeValue = (result) => `Estimated value: ${euro(result.hours * 12 * HOUR_VALUE)}`;
const TIME_NOTE = `Based on €${HOUR_VALUE} per hour saved.`;

const resultRows = (result) => [
  ["Potential extra monthly revenue", euro(result.revenue)],
  ["Potential extra monthly gross profit", euro(result.profit)],
  ["Potential monthly time savings", `${number(result.hours)} hours`, `${euro(result.hours * HOUR_VALUE)} in estimated time value`],
  ["Stock you don't need to buy upfront", `${euro(STOCK.value)}+`, `Just ${STOCK.models} of our best-selling styles, with one pair per available size.\nOur full catalogue includes ${number(STOCK.catalogue)}+ styles.`]
];

const plainRows = (rows) => rows.map(([label, value, note]) => `${label}: ${value}${note ? `\n(${note})` : ""}`).join("\n");

const tableRows = (rows) => `          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.map(([label, value, note]) => `
            <tr>
              <td style="padding:12px 0;border-bottom:1px solid #E8EBF2;color:#667085;font-size:14px;">${label}${note ? `<br><span style="font-size:12px;line-height:1.4;">${note.replace("\n", "<br>")}</span>` : ""}</td>
              <td align="right" style="white-space:nowrap;padding:12px 0 12px 12px;border-bottom:1px solid #E8EBF2;color:#101828;font-size:15px;font-weight:600;">${value}</td>
            </tr>`).join("")}
          </table>
`;

const RESULT_WHY = "You're receiving this email because a growth estimate was requested using your email address on lojiq.io. If this wasn't you, you can safely ignore this email.";

const TAGLINE = "More profit. Less manual work. More time to grow your business.";

export async function resultMail(input) {
  const result = calculate(input);
  const report = await growthReport({ input, result, growth: GROWTH, hourValue: HOUR_VALUE, stock: STOCK });
  return {
    subject: "Your personalised Lojiq growth estimate",
    text: [
      "Your store's potential with Lojiq",
      "",
      "Based on the numbers you shared with us, here's an estimate of what Lojiq could mean for your business.",
      "",
      ...yearRows(result).map(([label, value]) => `${label}: ${value} a year`),
      `${timeValue(result)} (${TIME_NOTE})`,
      TAGLINE,
      "",
      plainRows(resultRows(result)),
      "",
      "Your personalised growth report",
      "We've attached your full report, including a detailed breakdown of your results and how to get started with Lojiq.",
      "",
      "Let's explore what's possible for your store.",
      "We'd love to walk you through our network and show you how Lojiq could work for your business.",
      "Book a call: https://lojiq.io/#contact",
      "No commitment. Just a conversation about your business.",
      "",
      "Prefer to ask a few questions first? Simply reply to this email.",
      "",
      "These figures are illustrative estimates, not guaranteed results. See your attached report for the full calculation assumptions.",
      "",
      RESULT_WHY
    ].join("\n"),
    html: mailShell({
      title: "Your personalised Lojiq growth estimate",
      footer: RESULT_WHY,
      body: `          <h1 style="margin:0 0 8px;color:#101828;font-size:22px;line-height:1.3;">Your store's potential with Lojiq</h1>
          <p style="margin:0 0 18px;color:#344054;font-size:15px;line-height:1.55;">Based on the numbers you shared with us, here's an estimate of what Lojiq could mean for your business.</p>
          <div style="background:#4F65F6;background-image:linear-gradient(90deg,#3B82F0,#4F65F6);border-radius:12px;padding:10px 20px 16px;">${yearRows(result).map(([label, value], i) => `
            <div style="display:inline-block;width:48%;min-width:200px;vertical-align:top;">
              <p style="margin:8px 0 2px;color:#FFFFFF;font-size:14px;">${label}</p>
              <p style="margin:0;color:#FFFFFF;font-size:28px;line-height:1.2;font-weight:700;white-space:nowrap;">${value} <span style="font-size:14px;font-weight:400;">a year</span></p>${i === 1 ? `
              <p style="margin:4px 0 0;color:#FFFFFF;font-size:13px;line-height:1.4;font-weight:700;white-space:nowrap;">${timeValue(result)}</p>
              <p style="margin:2px 0 0;color:#E3EAFF;font-size:12px;line-height:1.4;">${TIME_NOTE}</p>` : ""}
            </div>`).join("")}
          </div>
          <p style="margin:12px 0 4px;color:#101828;font-size:14px;line-height:1.5;font-weight:600;text-align:center;">${TAGLINE}</p>
${tableRows(resultRows(result))}          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 24px;background:#F4F6FB;border-radius:12px;"><tr>
            <td width="40" style="padding:16px 0 16px 16px;vertical-align:top;">
              <div style="width:38px;height:46px;background:#FFFFFF;border:1px solid #CBD3E6;border-top:5px solid #3B6FF5;border-radius:5px;color:#3B6FF5;font-size:12px;line-height:46px;font-weight:700;text-align:center;">PDF</div>
            </td>
            <td style="padding:16px;vertical-align:top;">
              <p style="margin:0 0 4px;color:#101828;font-size:15px;font-weight:700;">Your personalised growth report</p>
              <p style="margin:0;color:#475467;font-size:14px;line-height:1.5;">We've attached your full report, including a detailed breakdown of your results and how to get started with Lojiq.</p>
            </td>
          </tr></table>
          <h2 style="margin:0 0 6px;color:#101828;font-size:18px;line-height:1.35;">Let's explore what's possible for your store.</h2>
          <p style="margin:0 0 16px;color:#344054;font-size:15px;line-height:1.55;">We'd love to walk you through our network and show you how Lojiq could work for your business.</p>
          <table role="presentation" cellpadding="0" cellspacing="0"><tr>
            <td style="background:#3B6FF5;border-radius:10px;"><a href="https://lojiq.io/#contact" style="display:inline-block;padding:13px 26px;color:#FFFFFF;font-size:15px;font-weight:700;text-decoration:none;">Book a call</a></td>
          </tr></table>
          <p style="margin:8px 0 16px;color:#667085;font-size:13px;line-height:1.5;">No commitment. Just a conversation about your business.</p>
          <p style="margin:0 0 18px;color:#344054;font-size:15px;line-height:1.55;">Prefer to ask a few questions first? Simply reply to this email.</p>
          <p style="margin:0;color:#667085;font-size:12px;line-height:1.5;">These figures are illustrative estimates, not guaranteed results. See your attached report for the full calculation assumptions.</p>
`
    }),
    attachments: [{ content: report.toString("base64"), filename: "Lojiq - Your Growth Report.pdf", type: "application/pdf", disposition: "attachment" }]
  };
}

export function calculationLeadMail({ email, input, news }) {
  const result = calculate(input);
  const rows = [["News by email", news ? "Yes" : "No"], ...inputRows(input), ...resultRows(result), ...yearRows(result).map(([label, value]) => [`${label} a year`, value])];
  const reply = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent("Your Lojiq growth estimate")}`;

  return {
    subject: `Calculator: ${email}, ${number(input.orders)} orders a month`,
    text: ["Someone used the calculator on lojiq.io", "", `Email: ${email}`, plainRows(rows)].join("\n"),
    html: mailShell({
      title: "New calculator result",
      footer: "Sent through the calculator on lojiq.io",
      body: `          <h1 style="margin:0 0 6px;color:#101828;font-size:22px;line-height:1.3;">New calculator result</h1>
          <p style="margin:0 0 16px;color:#667085;font-size:15px;line-height:1.5;"><a href="${reply}" style="color:#3B6FF5;text-decoration:none;font-weight:600;">${escapeHtml(email)}</a> worked out what Lojiq could do for their store.</p>
${tableRows(rows)}`
    })
  };
}

// "all", or a list of addresses while testing. Empty means no confirmation is sent.
export function confirmsTo(setting) {
  const list = String(setting || "").toLowerCase().split(",").map((item) => item.trim()).filter(Boolean);
  return (email) => list.includes("all") || list.includes(email.toLowerCase());
}

export function isWebsiteOrigin(origin) {
  return /^https:\/\/((www\.)?lojiq\.io|lojiq-website(-[a-z0-9]+)*\.onrender\.com)$/.test(origin || "");
}

// Per visitor and in total: the visitor's address can be made up, the total cannot.
export function createLimiter({ perVisitor = 5, total = 60, now = Date.now } = {}) {
  let hits = [];

  return (visitor) => {
    hits = hits.filter((hit) => now() - hit.at < HOUR);
    if (hits.length >= total || hits.filter((hit) => hit.visitor === visitor).length >= perVisitor) return false;
    hits.push({ visitor, at: now() });
    return true;
  };
}

export function createWebsiteLead({ sendMail, from, to, confirms = () => false, allow = createLimiter(), allowConfirm = createLimiter({ perVisitor: 2 }), allowResult = createLimiter({ perVisitor: 2 }) }) {
  const router = express.Router();
  const route = "/api/website/lead";
  const calculatorRoute = "/api/website/calculator";

  router.use([route, calculatorRoute], (req, res, next) => {
    res.vary("Origin");
    if (isWebsiteOrigin(req.headers.origin)) {
      res.set({
        "Access-Control-Allow-Origin": req.headers.origin,
        "Access-Control-Allow-Methods": "POST",
        "Access-Control-Allow-Headers": "Content-Type"
      });
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  router.post(route, async (req, res) => {
    // A field people never see. Filled in means a bot, which is told it worked.
    if (req.body?.website) return res.json({ ok: true });

    const { lead, error } = readLead(req.body);
    if (error) return res.status(400).json({ error });

    const visitor = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
    if (!allow(visitor)) return res.status(429).json({ error: "Too many requests. Please email us instead." });

    try {
      await sendMail({
        to,
        from: { email: mailAddress(from), name: "Lojiq website" },
        replyTo: lead.email,
        subject: `Call request: ${lead.company}`,
        text: [
          "New call request from lojiq.io",
          "",
          `Name: ${lead.name}`,
          `Email: ${lead.email}`,
          `Phone: ${lead.phone || "(none given)"}`,
          `Store: ${lead.company}`,
          `Website: ${lead.storeUrl || "(none given)"}`,
          "",
          lead.message || "(no message)"
        ].join("\n"),
        html: leadHtml(lead)
      });
      res.json({ ok: true });
    } catch (err) {
      console.error("Website lead not sent:", err.message);
      return res.status(502).json({ error: "Your request could not be sent. Please email us instead." });
    }

    // We have the request, so a failed confirmation is not the visitor's problem.
    if (!confirms(lead.email) || !allowConfirm(lead.email.toLowerCase())) return;
    try {
      await sendMail({ to: lead.email, from: { email: mailAddress(from), name: "Lojiq" }, replyTo: to, ...CONFIRMATION });
    } catch (err) {
      console.error("Website confirmation not sent:", err.message);
    }
  });

  router.post(calculatorRoute, async (req, res) => {
    if (req.body?.website) return res.json({ ok: true, mailed: true });

    const { error, ...calculation } = readCalculation(req.body);
    if (error) return res.status(400).json({ error });

    const visitor = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
    if (!allow(visitor)) return res.status(429).json({ error: "Too many requests." });

    try {
      await sendMail({ to, from: { email: mailAddress(from), name: "Lojiq website" }, replyTo: calculation.email, ...calculationLeadMail(calculation) });
    } catch (err) {
      console.error("Calculator lead not sent:", err.message);
      return res.status(502).json({ error: "Your results could not be emailed." });
    }

    // The page says whether the result was mailed, so it waits for this one.
    let mailed = false;
    if (confirms(calculation.email) && allowResult(calculation.email.toLowerCase())) {
      try {
        await sendMail({ to: calculation.email, from: { email: mailAddress(from), name: "Lojiq" }, replyTo: to, ...(await resultMail(calculation.input)) });
        mailed = true;
      } catch (err) {
        console.error("Calculator result not sent:", err.message);
      }
    }
    res.json({ ok: true, mailed });
  });

  return router;
}
