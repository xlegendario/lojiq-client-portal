import PDFDocument from "pdfkit";
import { fileURLToPath } from "node:url";

/*
 * The one-page PDF that goes with the calculator mail. It gets numbers only,
 * never text a visitor typed. The sum itself is in websiteLead.js.
 */
const LOGO = fileURLToPath(new URL("./assets/logo-report.png", import.meta.url));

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

  const text = (value, x, y, { size = 10, color = COLOR.ink, bold = false, ...options } = {}) =>
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size).fillColor(color).text(value, x, y, options);

  const brand = (x, y, width) => doc.linearGradient(x, y, x + width, y).stop(0, "#3FA5F0").stop(1, "#4F65F6");

  const card = (x, y, width, height, label, value, note) => {
    doc.roundedRect(x, y, width, height, 10).fill(COLOR.card);
    text(label, x + 14, y + 12, { size: 9, color: COLOR.grey, width: width - 28 });
    text(value, x + 14, y + 26, { size: 20, bold: true, width: width - 28, lineBreak: false });
    text(note, x + 14, y + 50, { size: 9, color: COLOR.grey, width: width - 28, lineGap: 1.5 });
  };

  const heading = (value, y) => text(value, LEFT, y, { size: 13, bold: true });

  // Header
  doc.rect(0, 0, PAGE.width, 206).fill(COLOR.dark);
  doc.image(LOGO, LEFT - 4, 24, { width: 104 });
  text(date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Amsterdam" }), LEFT, 38, { size: 9.5, color: "#A9B4C8", width: WIDTH, align: "right" });
  text("Your personalised growth report", LEFT, 82, { size: 26, bold: true, color: "#FFFFFF" });
  text("Discover what Lojiq could mean for your store, based on your own numbers.", LEFT, 116, { size: 11.5, color: "#C3CBDB" });

  // The one number to remember
  const hero = 148;
  doc.roundedRect(LEFT, hero, WIDTH, 102, 14).fill(brand(LEFT, hero, WIDTH));
  text("Your estimated annual business value", LEFT + 22, hero + 23, { size: 11.5, color: "#FFFFFF" });
  text(`${euro(result.year)} a year`, LEFT + 22, hero + 42, { size: 34, bold: true, color: "#FFFFFF", lineBreak: false });
  const side = LEFT + WIDTH - 162;
  doc.moveTo(side - 14, hero + 20).lineTo(side - 14, hero + 82).lineWidth(1).strokeOpacity(0.4).stroke("#FFFFFF").strokeOpacity(1);
  text("Potential extra gross profit", side, hero + 19, { size: 9.5, color: "#FFFFFF" });
  text(`${euro(result.profit * 12)} a year`, side, hero + 31, { size: 13, bold: true, color: "#FFFFFF" });
  text("Estimated value of time saved", side, hero + 55, { size: 9.5, color: "#FFFFFF" });
  text(`${euro(result.hours * hourValue * 12)} a year`, side, hero + 67, { size: 13, bold: true, color: "#FFFFFF" });

  // Online Consignment. The last card is wider, for its longer label.
  let y = 270;
  const small = 148;
  const wide = WIDTH - (small + GAP) * 2;
  heading("Online Consignment: expand your sales potential", y);
  text("Expand your catalogue with available consignment stock. You only pay for a pair once your customer buys it.", LEFT, y + 18, { size: 9.5, color: COLOR.grey, width: WIDTH });
  y += 37;
  card(LEFT, y, small, 82, "Potential extra revenue", euro(result.revenue), "a month");
  card(LEFT + small + GAP, y, small, 82, "Potential extra gross profit", euro(result.profit), "a month");
  card(LEFT + (small + GAP) * 2, y, wide, 82, "Illustrative stock investment avoided", `${euro(stock.value)}+`, `One pair per available size across ${stock.models} best-selling styles.`);

  // Auto-Sourcing
  y += 100;
  const half = (WIDTH - GAP) / 2;
  heading("Auto-Sourcing: reclaim your time", y);
  text("We handle sourcing and fulfilment across Europe, Asia and the USA, giving you more time to focus on growing your business.", LEFT, y + 18, { size: 9.5, color: COLOR.grey, width: WIDTH, lineGap: 1.5 });
  y += 49;
  card(LEFT, y, half, 70, "Pairs you currently source yourself", number(input.orders * (input.sourced / 100)), "a month");
  card(LEFT + half + GAP, y, half, 70, "Potential sourcing time saved", `${number(result.hours)} hours`, "a month");

  // Their numbers and what happens next
  y += 88;
  heading("Your store today", y);
  [
    ["Monthly orders", number(input.orders)],
    ["Average order value", euro(input.value)],
    ["Average profit margin", `${number(input.margin)}%`],
    ["Orders you need to source", `${number(input.sourced)}%`],
    ["Time spent on each sourced pair", `${number(input.minutes)} min`]
  ].forEach(([label, value], i) => {
    const row = y + 22 + i * 21;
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
    text(String(i + 1), right, row + 8, { size: 10.5, bold: true, color: COLOR.blue, width: 22, align: "center" });
    text(title, right + 32, row + 1, { size: 10.5, bold: true });
    text(note, right + 32, row + 14, { size: 9.5, color: COLOR.grey });
  });

  // Call to action
  y = 686;
  doc.roundedRect(LEFT, y, WIDTH, 38, 9).fill(brand(LEFT, y, WIDTH));
  text("Book a call at lojiq.io", LEFT, y + 13, { size: 13, bold: true, color: "#FFFFFF", width: WIDTH, align: "center" });
  doc.link(LEFT, y, WIDTH, 38, "https://lojiq.io/#contact");

  // How it was worked out
  doc.y = 735;
  for (const line of [
    `These estimates are based on your input, an assumed ${growth * 100}% increase in monthly orders, the potential elimination of your current manual sourcing time and an estimated time value of €${hourValue} per hour.`,
    `The upfront stock investment estimate is based on one pair per available size across ${stock.models} of our best-selling styles. This represents an illustrative inventory investment, not a direct financial saving.`,
    "The annual business value combines potential additional gross profit and the estimated value of time saved, rounded to the nearest €100. These figures are illustrative estimates, not guaranteed results."
  ]) text(line, LEFT, doc.y + 2.5, { size: 8, color: COLOR.grey, width: WIDTH, lineGap: 1 });
  text("Lojiq  |  lojiq.io  |  info@lojiq.io", LEFT, 819, { size: 8, color: COLOR.grey, width: WIDTH, align: "center" });

  doc.end();
  return done;
}
