#!/usr/bin/env node
// select-teasers.js — reliable quality filter + deal ranking for scraped Zillow data.
// Filters out junk (manufactured, land, no-zestimate, distorted $/sqft), then ranks the
// biggest list-vs-zestimate gaps. Writes the engine's teasers/<city>.json on --write.
//   node select-teasers.js <properties.json> <city> [--top N] [--write] [--min-deviation P]
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--'));
const cityIdx = args.indexOf(file) + 1;
const city = args[cityIdx] && !args[cityIdx].startsWith('--') ? args[cityIdx] : 'city';
let topN = 10, write = false, minDev = 5;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--top') topN = parseInt(args[i + 1], 10);
  if (args[i] === '--write') write = true;
  if (args[i] === '--min-deviation') minDev = parseFloat(args[i + 1]);
}

// ---- quality rules (the "reliable filter") ----
function passesQuality(r) {
  if (!r.price || r.price <= 0) return false;
  if (['MANUFACTURED', 'LOT', 'MOBILE', 'OTHER'].includes((r.homeType || '').toUpperCase())) return false;
  if (!r.beds || r.beds <= 0) return false;                       // land / commercial / data gaps
  if (!r.sqft || r.sqft <= 0) return false;
  if (!r.zestimate || r.zestimate <= 0) return false;             // can't compute deviation
  if (r.pricePerSqft && r.pricePerSqft < 40) return false;        // distorted (mobile-home-ish)
  if (r.pricePerSqft && r.pricePerSqft > 1500) return false;      // likely data error
  if (r.isNewConstruction && r.daysOnZillow == null) return false; // builder "from" pricing noise
  return true;
}

const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const candidates = data
  .filter(passesQuality)
  .map(r => {
    const dev = ((r.zestimate - r.price) / r.zestimate) * 100;
    return { ...r, deviationPct: Math.round(dev * 10) / 10 };
  })
  .filter(c => c.deviationPct >= minDev)
  .sort((a, b) => b.deviationPct - a.deviationPct);

const total = data.length;
const passed = candidates.length + data.filter(passesQuality).filter(r => {
  const dev = ((r.zestimate - r.price) / r.zestimate) * 100;
  return dev < minDev;
}).length;
const junk = total - data.filter(passesQuality).length;

console.log(`=== TEASER SELECTION: ${city} ===`);
console.log(`total listings: ${total} | passed quality filter: ${data.filter(passesQuality).length} (${(100 * data.filter(passesQuality).length / total).toFixed(0)}%) | junk removed: ${junk} (${(100 * junk / total).toFixed(0)}%)`);
console.log(`candidates ≥ ${minDev}% under zestimate: ${candidates.length}`);
console.log('--- TOP DEALS (ranked by deviation) ---');
for (const c of candidates.slice(0, topN)) {
  const rehab = Math.max(5000, Math.round((c.sqft * 12) / 500) * 500); // cosmetic heuristic $12/sqft
  console.log(`  ${c.deviationPct.toFixed(1)}% under | $${c.price.toLocaleString()} vs zest $${c.zestimate.toLocaleString()} | ${c.beds}bd/${c.baths}ba ${c.sqft.toLocaleString()}sqft ($${c.pricePerSqft}/sqft) | ${c.city}, ${c.zip} | ${c.street || c.address}`);
  console.log(`      → teaser: list $${c.price.toLocaleString()} | ARV $${c.zestimate.toLocaleString()} | dev ${c.deviationPct.toFixed(0)}% | rehab ~$${rehab.toLocaleString()}`);
}

if (write && candidates.length) {
  const best = candidates[0];
  const rehab = Math.max(5000, Math.round((best.sqft * 12) / 500) * 500);
  // prefer the live engine checkout over a legacy sibling folder
  const os = require('os');
  const outDirs = [
    path.join(os.homedir(), 'apex-outreach-engine', 'teasers'),
    path.join(__dirname, '..', 'engine', 'teasers'),
  ];
  const outDir = outDirs.find((p) => fs.existsSync(path.dirname(p))) || outDirs[0];
  fs.mkdirSync(outDir, { recursive: true });
  const slug = city.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const out = {
    listPrice: '$' + best.price.toLocaleString(),
    arv: '$' + best.zestimate.toLocaleString(),
    deviation: best.deviationPct.toFixed(0) + '%',
    rehab: '~$' + rehab.toLocaleString() + ' cosmetic (heuristic)',
    source: best.url,
    address: best.street || best.address,
    zip: best.zip,
    beds: best.beds, baths: best.baths, sqft: best.sqft,
    selectedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outDir, `${slug}.json`), JSON.stringify(out, null, 1));
  console.log(`\n✅ teaser written → engine/teasers/${slug}.json`);
  console.log(JSON.stringify(out, null, 1));
}
