import express from "express";

/*
 * The "Book a call" form on lojiq.io.
 *
 * The website is static files, so it cannot send mail itself. It posts here
 * and the request goes to Lojiq's own inbox; nothing is stored. The visitor
 * gets one confirmation with fixed text, at most twice an hour per address.
 */

const FIELDS = { name: 120, email: 200, phone: 40, company: 250, storeUrl: 250, message: 4000 };
const HOUR = 60 * 60 * 1000;

const oneLine = (value) => value.replace(/[\r\n\t]+/g, " ").trim();

export function readLead(body) {
  const lead = {};

  for (const [field, max] of Object.entries(FIELDS)) {
    const value = body?.[field] ?? "";
    if (typeof value !== "string" || value.length > max) return { error: `Please check the field "${field}".` };
    lead[field] = field === "message" ? value.trim() : oneLine(value);
  }

  if (!lead.name || !lead.company) return { error: "Please fill in your name and your store." };
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(lead.email)) return { error: "Please check your email address." };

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

export function createWebsiteLead({ sendMail, from, to, confirms = () => false, allow = createLimiter(), allowConfirm = createLimiter({ perVisitor: 2 }) }) {
  const router = express.Router();
  const route = "/api/website/lead";

  router.use(route, (req, res, next) => {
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

  return router;
}
