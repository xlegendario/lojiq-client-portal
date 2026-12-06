/*
 * modelFor, copied unchanged from shopify-active-product-sync storefrontOrder.js
 * (882c995) - the rules UNION's model filter is built with. Change it there
 * first, then copy it here.
 */
const pyTitle = (s) => String(s).toLowerCase().replace(/[a-z]+/g, (w) => w[0].toUpperCase() + w.slice(1));

// Checked first: names the longlist rules get wrong or do not know.
const EXTRA = [
  [/travis scott/, "Travis Scott"],
  [/foam r(u?n)?n?r/, "Yeezy Foam Runner"],
  [/gel[- ]kayano (\d+)/, "Gel-Kayano {0}"],
  [/gel[- ]cumulus (\d+)/, "Gel-Cumulus {0}"],
  [/\bsl ?72\b/, "SL 72"],
  [/timberland 6["\- ]/, "Timberland 6-Inch"],
  [/birkenstock boston/, "Birkenstock Boston"],
  [/ugg funkette/, "UGG Funkette"],
  [/ugg classic micro/, "UGG Classic Micro"],
  [/pegasus/, "Pegasus"],
  [/vaporfly/, "Vaporfly"],
  [/abzorb 2000/, "New Balance Abzorb 2000"],
  [/nike gato/, "Gato"],
  [/rx moc/, "Salomon RX Moc 3.0"],
  [/on running (cloud\w*)/, "On {0}"],
  [/phantom/, "Phantom"],
  [/air max (2013)/, "Air Max {0}"],
  [/air force 3/, "Air Force 3"],
  [/vaporwaffle/, "Vaporwaffle"],
  [/lebron/, "LeBron"],
  [/winflo/, "Winflo"],
  [/zoom field jaxx/, "Zoom Field Jaxx"],
  [/general purpose shoe/, "Tom Sachs General Purpose Shoe"],
  [/air liquid max/, "Air Liquid Max"],
  [/air bakin/, "Air Bakin"],
  [/air dunk jumbo/, "Dunk Jumbo"],
  [/spzl|spezial/, "Handball Spezial"],
  [/autry medalist/, "Autry Medalist"],
  [/brick clog/, "Crocs Classic Clog"],
  [/fly cap/, "Caps"]
];

// The longlist's rules (longlist/build.py, 14-11-2026): regex on the lowercase title, model.
const MODELS = [
  [/jordan 1 (retro )?high|air jordan 1 high|jordan 1 retro high/, "Jordan 1 High"],
  [/jordan 1 (retro )?low|air jordan 1 low/, "Jordan 1 Low"],
  [/jordan 1 mid/, "Jordan 1 Mid"],
  [/jordan (\d{1,2})\b/, "Jordan {0}"],
  [/air max (1|90|95|97|plus|dn|270|180|tl 2\.5|tl|ltd|2090|720|bw|90 futura)\b/, "Air Max {0}"],
  [/air force 1/, "Air Force 1"],
  [/sb dunk (low|high)/, "SB Dunk {0}"],
  [/dunk (low|high)/, "Dunk {0}"],
  [/vomero 5|zoom vomero 5/, "Vomero 5"],
  [/vomero/, "Vomero"],
  [/p-?6000/, "P-6000"],
  [/kobe (\d+)/, "Kobe {0}"],
  [/shox/, "Shox"],
  [/cortez/, "Cortez"],
  [/total 90/, "Total 90"],
  [/v2k/, "V2K"],
  [/blazer/, "Blazer"],
  [/samba/, "Samba"],
  [/gazelle/, "Gazelle"],
  [/campus/, "Campus 00s"],
  [/spezial/, "Handball Spezial"],
  [/sl 72/, "SL 72"],
  [/taekwondo/, "Taekwondo"],
  [/superstar/, "Superstar"],
  [/forum/, "Forum"],
  [/yeezy (boost )?(350|380|700|500|450)/, "Yeezy {1}"],
  [/yeezy slide|yzy slide|ys-01|ys slide/, "Yeezy Slide"],
  [/foam r(unne)?r|foam rnnr/, "Yeezy Foam Runner"],
  [/mind 00(\d)/, "Nike Mind 00{0}"],
  [/air max sunder/, "Air Max Sunder"],
  [/moon shoe/, "Moon Shoe"],
  [/killshot/, "Killshot 2"],
  [/mercurial/, "Mercurial Vapor"],
  [/jumpman jack/, "Jumpman Jack"],
  [/cj1|t-rexx/, "CJ1 T-Rexx"],
  [/nocta/, "NOCTA"],
  [/(knvb|jersey)/, "Jersey"],
  [/xlg/, "XLG Runner Deluxe"],
  [/chinese track top|ctt/, "CTT Chinese Track Top"],
  [/bw army/, "BW Army"],
  [/adistar/, "Adistar Jellyfish"],
  [/ultra ?boost/, "Ultraboost"],
  [/f50/, "F50"],
  [/classic clog/, "Crocs Classic Clog"],
  [/chuck taylor|chuck 70/, "Chuck Taylor"],
  [/old skool/, "Old Skool"],
  [/cloudtilt/, "Cloudtilt"],
  [/progrid omni 9|omni 9/, "ProGrid Omni 9"],
  [/speedcat/, "Speedcat"],
  [/bailey button/, "UGG Bailey Button"],
  [/ua sola/, "UA Sola"],
  [/bambino/, "Le Grand Bambino"],
  [/royal pop/, "Royal Pop"],
  [/denim tears/, "Denim Tears"],
  [/new balance (\d{3,4}[a-z0-9]*)/, "New Balance {0}"],
  [/\b(9060|2002r|1906r|1906d|550|530|990v\d|991|992|993|1000|204l|740|860v2|327|574|1500)\b/, "New Balance {0}"],
  [/gel-?kayano (\d+)/, "Gel-Kayano {0}"],
  [/gel-?nyc/, "Gel-NYC"],
  [/gel-?(1130|1090|quantum|lyte iii|venture 6|nimbus \d+)/, "Gel-{0}"],
  [/gt-?2160/, "GT-2160"],
  [/ugg.*?(tasman|tazz|classic ultra mini|classic mini|lowmel|goldenstar|classic short|classic tall)/, "UGG {0}"],
  [/\b(xt-6|xt-4|acs pro|speedcross \d)/, "Salomon {0}"],
  [/6[- ]inch|6 in\b/, "Timberland 6-Inch"],
  [/essentials.*(summer set)/, "Essentials Summer Set"],
  [/essentials.*(full set|tracksuit)/, "Essentials Full Set"],
  [/essentials.*(hoodie|hooded)/, "Essentials Hoodie"],
  [/essentials.*(sweatpant|pant|broek)/, "Essentials Sweatpants"],
  [/essentials.*(short)/, "Essentials Shorts"],
  [/essentials.*(t-shirt|tee)/, "Essentials T-Shirt"],
  [/essentials.*(crewneck|sweater|sweatshirt)/, "Essentials Crewneck"],
  [/essentials/, "Essentials"],
  [/(peterson|hank|blakey|wayne)/, "Maison Mihara {0}"]
];

const FIX = {
  "Salomon Xt-6": "Salomon XT-6",
  "Salomon Xt-4": "Salomon XT-4",
  "New Balance 740V2": "New Balance 740v2"
};

const fill = (template, groups) => template.replace(/\{(\d)\}/g, (_, i) => groups[Number(i)] ?? "").replace(/ {2,}/g, " ").trim();

/* The model a page belongs to, read from its title; "" when no rule knows it. */
export function modelFor(title) {
  const t = String(title || "").toLowerCase();

  for (const [rx, model] of EXTRA) {
    const m = t.match(rx);
    if (m) return fill(model, m.slice(1).map((x) => (x && !/^\d/.test(x) ? pyTitle(x) : x || "")));
  }

  for (const [rx, model] of MODELS) {
    const m = t.match(rx);
    if (!m) continue;
    const groups = m.slice(1)
      .map((x) => (x && !/^\d/.test(x) ? pyTitle(x) : x || ""))
      .map((x) => (/^\d+[a-z]+$/i.test(x) ? x.toUpperCase() : x));
    const name = fill(model, groups.length ? groups : [""]);
    return FIX[name] || name;
  }

  return "";
}
