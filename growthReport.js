import PDFDocument from "pdfkit";
import { fileURLToPath } from "node:url";

/*
 * The one-page PDF that goes with the calculator mail. It gets numbers only,
 * never text a visitor typed. The sum itself is in websiteLead.js.
 */
const asset = (name) => fileURLToPath(new URL(`./assets/${name}`, import.meta.url));
const LOGO = asset("logo-report.png");

// The font travels inside the PDF. With the built-in Helvetica every PDF reader
// picks its own lookalike, and on a Mac the euro sign then overlapped the digits.
const FONT = { normal: asset("inter-400.ttf"), bold: asset("inter-700.ttf") };

const PAGE = { width: 595.28, height: 841.89 };
const LEFT = 44;
const WIDTH = PAGE.width - LEFT * 2;
const GAP = 12;
const COLOR = { dark: "#0B0F1A", ink: "#101828", grey: "#667085", line: "#E4E8F0", card: "#F4F6FB", blue: "#3B5BF0" };

const number = (n) => Math.round(n).toLocaleString("en-US");
const euro = (n) => `€${number(n)}`;

export function growthReport({ input, result, growth, hourValue, stock, date = new Date() }) {
  const doc = new PDFDocument({
    size: "A4",
    margin: 0,
    info: { Title: "Your personalised growth report", Author: "Lojiq" }
  });
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  doc.registerFont("normal", FONT.normal);
  doc.registerFont("bold", FONT.bold);

  const text = (value, x, y, { size = 10, color = COLOR.ink, bold = false, ...options } = {}) =>
    doc.font(bold ? "bold" : "normal").fontSize(size).fillColor(color).text(value, x, y, options);

  const brand = (x, y, width) => doc.linearGradient(x, y, x + width, y).stop(0, "#3FA5F0").stop(1, "#4F65F6");

  // One line, made smaller when it would not fit
  const amount = (value, x, y, width, { size, color = COLOR.ink }) => {
    doc.font("bold").fontSize(size);
    const fitted = Math.min(size, (size * width) / doc.widthOfString(value));
    text(value, x, y + (size - fitted) * 0.8, { size: fitted, bold: true, color, lineBreak: false });
  };

  const card = (x, y, width, height, label, value, note) => {
    doc.roundedRect(x, y, width, height, 10).fill(COLOR.card);
    text(label, x + 14, y + 11, { size: 8.5, color: COLOR.grey, width: width - 28, lineGap: 1 });
    amount(value, x + 14, doc.y + 2, width - 28, { size: 19 });
    const small = { width: width - 28, lineGap: 1 };
    doc.font("normal").fontSize(8);
    text(note, x + 14, y + height - 11 - doc.heightOfString(note, small), { size: 8, color: COLOR.grey, ...small });
  };

  const heading = (value, y) => text(value, LEFT, y, { size: 13, bold: true });

  // Header
  doc.rect(0, 0, PAGE.width, 206).fill(COLOR.dark);
  doc.image(LOGO, LEFT - 4, 24, { width: 104 });
  text(date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Amsterdam" }), LEFT, 38, { size: 9.5, color: "#A9B4C8", width: WIDTH, align: "right" });
  text("Your personalised growth report", LEFT, 76, { size: 26, bold: true, color: "#FFFFFF" });
  text("Discover what Lojiq could mean for your store, based on your own numbers.", LEFT, 112, { size: 11.5, color: "#C3CBDB" });

  // The two results to remember
  const hero = 138;
  const half = (WIDTH - GAP) / 2;
  doc.roundedRect(LEFT, hero, WIDTH, 118, 14).fill(brand(LEFT, hero, WIDTH));
  doc.moveTo(LEFT + WIDTH / 2, hero + 18).lineTo(LEFT + WIDTH / 2, hero + 100).lineWidth(1).strokeOpacity(0.4).stroke("#FFFFFF").strokeOpacity(1);
  [
    ["Potential extra gross profit", euro(result.profit * 12)],
    ["Potential time savings", `${number(result.hours * 12)} hours`]
  ].forEach(([label, value], i) => {
    const x = LEFT + 22 + i * (WIDTH / 2);
    text(label, x, hero + 16, { size: 11, color: "#FFFFFF" });
    amount(value, x, hero + 31, WIDTH / 2 - 44, { size: 29, color: "#FFFFFF" });
    text("a year", x, hero + 66, { size: 11, color: "#FFFFFF" });
  });
  // Shown next to the hours, never added to the profit
  text(`Estimated value: ${euro(result.hours * 12 * hourValue)}`, LEFT + 22 + WIDTH / 2, hero + 82, { size: 10, bold: true, color: "#FFFFFF" });
  text(`Based on €${hourValue} per hour saved.`, LEFT + 22 + WIDTH / 2, hero + 97, { size: 8, color: "#E3EAFF" });

  // Online Consignment
  let y = 270;
  const wide = 189; // The stock card explains the most
  const narrow = (WIDTH - GAP * 2 - wide) / 2;
  heading("Online Consignment: expand your sales potential", y);
  text("Expand your catalogue with available consignment stock. You only pay for a pair once your customer buys it.", LEFT, y + 18, { size: 8.4, color: COLOR.grey, width: WIDTH });
  y += 36;
  card(LEFT, y, narrow, 109, "Potential extra\nmonthly revenue", euro(result.revenue), `With ${growth * 100}% more orders`);
  card(LEFT + narrow + GAP, y, narrow, 109, "Potential extra\nmonthly gross profit", euro(result.profit), `At your ${number(input.margin)}% margin`);
  card(LEFT + (narrow + GAP) * 2, y, wide, 109, "Stock you don't need\nto buy upfront", `${euro(stock.value)}+`, `Just ${stock.models} of our best-selling styles, with one pair per available size.\nOur full catalogue includes ${number(stock.catalogue)}+ styles.`);

  // Auto-Sourcing
  y += 123;
  heading("Auto-Sourcing: reclaim your time", y);
  text("We handle sourcing and fulfilment across Europe, Asia and the USA, giving you more time to focus on growing your business.", LEFT, y + 18, { size: 8.4, color: COLOR.grey, width: WIDTH });
  y += 36;
  card(LEFT, y, half, 84, "Pairs you currently source yourself", number(input.orders * (input.sourced / 100)), "A month");
  card(LEFT + half + GAP, y, half, 84, "Potential monthly time savings", `${number(result.hours)} hours`, `${euro(result.hours * hourValue)} in estimated time value\nAt ${number(input.minutes)} minutes per pair`);

  // Their numbers and what happens next
  y += 97;
  heading("Your store today", y);
  [
    ["Monthly orders", number(input.orders)],
    ["Average order value", euro(input.value)],
    ["Average profit margin", `${number(input.margin)}%`],
    ["Orders you need to source", `${number(input.sourced)}%`],
    ["Time spent on each sourced pair", `${number(input.minutes)} min`]
  ].forEach(([label, value], i) => {
    const row = y + 22 + i * 20;
    text(label, LEFT, row + 5, { size: 10, color: COLOR.grey, lineBreak: false });
    text(value, LEFT, row + 5, { size: 10, bold: true, width: half - 14, align: "right" });
    doc.moveTo(LEFT, row + 20).lineTo(LEFT + half - 14, row + 20).lineWidth(0.7).stroke(COLOR.line);
  });

  const right = LEFT + half + GAP;
  text("Getting started", right, y, { size: 13, bold: true });
  [
    ["Book a call", "Let's explore the opportunities for your store."],
    ["Install our Shopify app", "Just 5 minutes of your time."],
    ["Start selling with Lojiq", "We handle the setup. Usually live within 24 hours."]
  ].forEach(([title, note], i) => {
    const row = y + 24 + i * 36;
    doc.circle(right + 11, row + 12, 11).fill("#E6EBFF");
    text(String(i + 1), right, row + 5.5, { size: 10.5, bold: true, color: COLOR.blue, width: 22, align: "center" });
    text(title, right + 32, row + 1, { size: 10.5, bold: true });
    text(note, right + 32, row + 14, { size: 9, color: COLOR.grey });
  });

  // Call to action
  y = 695;
  doc.roundedRect(LEFT, y, WIDTH, 38, 9).fill(brand(LEFT, y, WIDTH));
  text("Book a call at lojiq.io", LEFT, y + 11, { size: 13, bold: true, color: "#FFFFFF", width: WIDTH, align: "center" });
  doc.link(LEFT, y, WIDTH, 38, "https://lojiq.io/#contact");

  // How it was worked out
  doc.y = 741;
  for (const line of [
    `The extra revenue and gross profit show an illustrative growth scenario: ${growth * 100}% more monthly orders, at your own order value and margin.`,
    `The time savings assume that Lojiq fully takes over the sourcing work you described, at the time per pair you filled in. The time value is an estimate of €${hourValue} per hour and is not part of the gross profit.`,
    `The stock amount is an example of an inventory investment: one pair per available size across ${stock.models} of our best-selling styles. It is not a guaranteed financial saving.`,
    "Annual results are twelve times the monthly results, before rounding. All figures are illustrative estimates, not guaranteed results."
  ]) text(line, LEFT, doc.y + 2, { size: 7.5, color: COLOR.grey, width: WIDTH, lineGap: 1 });
  text("Lojiq  |  lojiq.io  |  info@lojiq.io", LEFT, 819, { size: 8, color: COLOR.grey, width: WIDTH, align: "center" });

  doc.end();
  return done;
}
