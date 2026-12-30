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
    info: { Title: "Your Lojiq growth estimate", Author: "Lojiq" }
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
    text(label, x + 14, y + 13, { size: 9.5, color: COLOR.grey, width: width - 28 });
    text(value, x + 14, y + 29, { size: 20, bold: true, width: width - 28, lineBreak: false });
    text(note, x + 14, y + 54, { size: 9, color: COLOR.grey, width: width - 28, lineGap: 1.5 });
  };

  const heading = (value, y) => text(value, LEFT, y, { size: 13, bold: true });

  // Header
  doc.rect(0, 0, PAGE.width, 226).fill(COLOR.dark);
  doc.image(LOGO, LEFT - 4, 30, { width: 104 });
  text(date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Amsterdam" }), LEFT, 44, { size: 9.5, color: "#A9B4C8", width: WIDTH, align: "right" });
  text("Your growth estimate", LEFT, 92, { size: 27, bold: true, color: "#FFFFFF" });
  text("What Lojiq could mean for your store, based on your own numbers.", LEFT, 127, { size: 11.5, color: "#C3CBDB" });

  // The one number to remember
  const hero = 162;
  doc.roundedRect(LEFT, hero, WIDTH, 104, 14).fill(brand(LEFT, hero, WIDTH));
  text("Your estimated annual potential", LEFT + 22, hero + 24, { size: 11.5, color: "#FFFFFF" });
  text(`${euro(result.year)} a year`, LEFT + 22, hero + 43, { size: 34, bold: true, color: "#FFFFFF", lineBreak: false });
  const side = LEFT + WIDTH - 178;
  doc.moveTo(side - 16, hero + 20).lineTo(side - 16, hero + 84).lineWidth(1).strokeOpacity(0.4).stroke("#FFFFFF").strokeOpacity(1);
  text("Extra profit", side, hero + 20, { size: 9.5, color: "#FFFFFF" });
  text(`${euro(result.profit * 12)} a year`, side, hero + 32, { size: 13, bold: true, color: "#FFFFFF" });
  text("Value of your time", side, hero + 56, { size: 9.5, color: "#FFFFFF" });
  text(`${euro(result.hours * hourValue * 12)} a year`, side, hero + 68, { size: 13, bold: true, color: "#FFFFFF" });

  // Online Consignment
  let y = 288;
  const third = (WIDTH - GAP * 2) / 3;
  heading("Online Consignment: more to sell", y);
  text("Sell pairs from our network on your own store. You only pay for a pair once your customer buys it.", LEFT, y + 18, { size: 10, color: COLOR.grey, width: WIDTH });
  y += 38;
  card(LEFT, y, third, 88, "Extra revenue", euro(result.revenue), "a month");
  card(LEFT + third + GAP, y, third, 88, "Extra profit", euro(result.profit), "a month");
  card(LEFT + (third + GAP) * 2, y, third, 88, "Stock you don't have to buy", `${euro(stock.value)}+`, `one pair per available size of ${stock.models} best sellers`);

  // Auto-Sourcing
  y += 108;
  const half = (WIDTH - GAP) / 2;
  heading("Auto-Sourcing: less work", y);
  text("Sold a pair you don't have? We search and buy it for you across Europe, Asia and the USA.", LEFT, y + 18, { size: 10, color: COLOR.grey, width: WIDTH });
  y += 38;
  card(LEFT, y, half, 78, "Pairs you now source yourself", number(input.orders * (input.sourced / 100)), "a month");
  card(LEFT + half + GAP, y, half, 78, "Time you could get back", `${number(result.hours)} hours`, "a month");

  // Their numbers and what happens next
  y += 100;
  heading("Your numbers", y);
  [
    ["Monthly orders", number(input.orders)],
    ["Average order value", euro(input.value)],
    ["Average profit margin", `${number(input.margin)}%`],
    ["Orders you need to source", `${number(input.sourced)}%`],
    ["Time spent sourcing each pair", `${number(input.minutes)} min`]
  ].forEach(([label, value], i) => {
    const row = y + 22 + i * 21;
    text(label, LEFT, row + 5, { size: 10, color: COLOR.grey, lineBreak: false });
    text(value, LEFT, row + 5, { size: 10, bold: true, width: half - 14, align: "right" });
    doc.moveTo(LEFT, row + 20).lineTo(LEFT + half - 14, row + 20).lineWidth(0.7).stroke(COLOR.line);
  });

  const right = LEFT + half + GAP;
  text("Getting started", right, y, { size: 13, bold: true });
  [
    ["Book a call", "We look at your store together."],
    ["Install our Shopify app", "Takes about 5 minutes of your time."],
    ["Start selling", "Usually live within 24 hours."]
  ].forEach(([title, note], i) => {
    const row = y + 24 + i * 36;
    doc.circle(right + 11, row + 12, 11).fill("#E6EBFF");
    text(String(i + 1), right, row + 8, { size: 10.5, bold: true, color: COLOR.blue, width: 22, align: "center" });
    text(title, right + 32, row + 1, { size: 10.5, bold: true });
    text(note, right + 32, row + 14, { size: 9.5, color: COLOR.grey });
  });

  // Call to action
  y = 722;
  doc.roundedRect(LEFT, y, WIDTH, 42, 9).fill(brand(LEFT, y, WIDTH));
  text("Book a call at lojiq.io", LEFT, y + 15, { size: 13, bold: true, color: "#FFFFFF", width: WIDTH, align: "center" });
  doc.link(LEFT, y, WIDTH, 42, "https://lojiq.io/#contact");

  text(
    `These are estimates, not guaranteed results. They are based on your numbers, ${growth * 100}% more orders and €${hourValue} per hour of your time. The annual potential is rounded to the nearest €100.`,
    LEFT, 777, { size: 8.5, color: COLOR.grey, width: WIDTH, lineGap: 1.5 }
  );
  text("Lojiq  |  lojiq.io  |  info@lojiq.io", LEFT, 811, { size: 8.5, color: COLOR.grey, width: WIDTH, align: "center" });

  doc.end();
  return done;
}
