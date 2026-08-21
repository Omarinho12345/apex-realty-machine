#!/usr/bin/env node
// comps-redfin.js — REAL sold comps from Redfin's stingray gis-csv API.
// WHY: Texas is a non-disclosure state — Zillow has no legal source for sold prices there
// (proven live 2026-08-21: SSR price=0, GraphQL priceHistory price:null on every record).
// Redfin shows MLS-reported sold prices publicly, free.
//
//   node comps-redfin.js <address> <zip> [lat] [lng] [ppsf]
//   node comps-redfin.js --from properties_<CITY>_<ST>.json <street-substring>
//
// Output: 3-5 comps {street, price, beds, baths, area, ppsf, soldDate} — same contract as the
// brief-gen QA gate (price + $/sqft + sold proof). Never fabricates: no price → no comp.
//
// Technique: same as the Zillow scraper — in-page fetch with credentials:'include' on a
// redfin.com origin. gis-csv params (captured from Redfin's own site + Wayback 2024):
//   region_id=<zip>&region_type=2  (zip regions use the zip as id), status=9 (sold),
//   sold_within_days=365, sf=1,2,3,5,6,7, uipt=1,2,3,4,5,6, v=8
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs');
const path = require('path');
puppeteer.use(StealthPlugin());
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const num = (v) => {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) { const n = Number(v.replace(/[^0-9.-]/g, '')); return isFinite(n) ? n : null; }
  return null;
};
const haversineMi = (a, b) => {
  if (!a || !b || a[0] == null || b[0] == null) return null;
  const R = 3958.8, dLat = (b[0] - a[0]) * Math.PI / 180, dLng = (b[1] - a[1]) * Math.PI / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * Math.PI / 180) * Math.cos(b[0] * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
};
const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const normalizeDate = (s) => {
  const t = String(s || '').trim();
  if (!t) return null;
  // "March-27-2026" → "3/27/2026"; also accept ISO / epoch
  const m = t.match(/^([A-Za-z]+)[-\/](\d{1,2})[-\/](\d{4})$/);
  if (m && MONTHS[m[1].toLowerCase()]) return `${MONTHS[m[1].toLowerCase()]}/${m[2]}/${m[3]}`;
  const m2 = t.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (m2) return `${Number(m2[1])}/${Number(m2[2])}/${m2[3]}`;
  return t;
};

// minimal RFC-4180 CSV parser (handles quoted fields with embedded commas)
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(f => f.trim())) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field || row.length) { row.push(field); if (row.some(f => f.trim())) rows.push(row); }
  if (!rows.length) throw new Error('empty CSV');
  const header = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => {
    const o = {};
    header.forEach((h, i) => { o[h] = (r[i] || '').trim(); });
    return o;
  });
}

const REGION_CACHE_FILE = path.join(__dirname, 'redfin_region_ids.json');

// Resolve a zip code to Redfin's internal region id (region_type=2 = zip).
// Source: Wayback Machine snapshots of redfin.com/zipcode/<zip> — the page embeds
// {"id":<internalId>,"type":2,"name":"<zip>"}. Region ids are stable database keys.
// Cached in redfin_region_ids.json so each new zip costs one wayback call.
async function zipRegionId(zip) {
  try {
    const cache = JSON.parse(fs.readFileSync(REGION_CACHE_FILE, 'utf8'));
    if (cache[zip]) return cache[zip];
  } catch {}
  const url = 'http://web.archive.org/web/2024id_/https://www.redfin.com/zipcode/' + encodeURIComponent(zip);
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!resp.ok) return null;
    const html = await resp.text();
    // both 2024 and 2025 snapshots embed the region in plain JS: 'region_id': '<id>','region_type_id': '2'
    const m = html.match(/'region_id'\s*:\s*'(\d+)'\s*,\s*'region_type_id'\s*:\s*'2'/);
    if (!m) return null;
    const id = Number(m[1]);
    try {
      let cache = {};
      try { cache = JSON.parse(fs.readFileSync(REGION_CACHE_FILE, 'utf8')); } catch {}
      cache[zip] = id;
      fs.writeFileSync(REGION_CACHE_FILE, JSON.stringify(cache, null, 1));
    } catch {}
    return id;
  } catch { return null; }
}

// Core: fetch + validate sold comps for a zip. `page` must be on a redfin.com origin.
async function redfinSoldComps(page, { zip, lat, lng, ppsf, maxMiles = 4, limit = 5 }) {
  const regionId = await zipRegionId(zip);
  if (!regionId) return { err: 'could not resolve Redfin region id for zip ' + zip };
  const q = 'al=1&num_homes=350&ord=redfin-recommended-asc&page_number=1&region_id=' + regionId +
    '&region_type=2&sold_within_days=365&sf=1,2,3,5,6,7&status=9&uipt=1,2,3,4,5,6&v=8';
  const r = await page.evaluate(async (query) => {
    const resp = await fetch('/stingray/api/gis-csv?' + query, { credentials: 'include' });
    if (!resp.ok) return { err: 'HTTP ' + resp.status };
    const t = await resp.text();
    const m = t.match(/^\{[^]*?\}&&(\{.*)$/s); // strip JSONP-ish prefix if present
    return { csv: m ? m[1] : t };
  }, q);
  if (r.err) return { err: r.err };
  if (process.env.REDFIN_DEBUG_CSV === '1') {
    fs.writeFileSync(path.join(__dirname, 'comps_redfin_raw.csv'), r.csv);
  }
  let rows;
  try { rows = parseCsv(r.csv); }
  catch (e) { return { err: 'CSV parse failed: ' + e.message }; }
  const urlKey = Object.keys(rows[0] || {}).find(k => /^URL/.test(k)) || 'URL';
  const valid = [];
  for (const row of rows) {
    const price = num(row.PRICE);
    const area = num(row['SQUARE FEET']);
    const soldDate = normalizeDate(row['SOLD DATE']);
    const status = (row.STATUS || '').trim();
    const saleType = (row['SALE TYPE'] || '').trim();
    const clat = num(row.LATITUDE), clng = num(row.LONGITUDE);
    if (!price || price <= 0 || !area || area <= 0) continue;          // never fabricate — price required
    if (!soldDate) continue;                                            // strict sold-date validation
    if (!/sold/i.test(status) && !/past sale/i.test(saleType)) continue; // must be a sale
    const dist = haversineMi([lat, lng], [clat, clng]);
    if (maxMiles && (dist == null || dist > maxMiles)) continue;
    valid.push({
      street: (row.ADDRESS || '').trim(),
      city: (row.CITY || '').trim(),
      zip: (row['ZIP OR POSTAL CODE'] || '').trim(),
      price, beds: num(row.BEDS), baths: num(row.BATHS), area,
      ppsf: num(row['$/SQUARE FEET']) ?? Math.round(price / area),
      soldDate,
      dist: dist == null ? null : Math.round(dist * 10) / 10,
      statusText: status,
      propertyType: (row['PROPERTY TYPE'] || '').trim(),
      source: 'redfin',
      url: row[urlKey] || null,
    });
  }
  // SFH-brief quality: prefer single-family comps; fall back to condos/other only if <3 houses
  let comps = valid;
  const houses = valid.filter(v => !/condo|co-?op|apartment/i.test(v.propertyType || ''));
  if (houses.length >= 3) comps = houses;
  if (!comps.length) return { err: 'no validated sold comps (Redfin returned ' + rows.length + ' rows; price/date/distance filters rejected all)' };
  // tiered: closest first, then $/sqft-similar to the subject (single comparator — one pass)
  comps.sort((a, b) => {
    const d = (a.dist ?? 99) - (b.dist ?? 99);
    if (d !== 0) return d;
    if (ppsf) return Math.abs(a.ppsf - ppsf) - Math.abs(b.ppsf - ppsf);
    return 0;
  });
  return { comps: comps.slice(0, limit), total: comps.length };
}

async function main() {
  const args = process.argv.slice(2);
  let street = null, zip = null, lat = null, lng = null, ppsf = null;
  let propsFile = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--from') propsFile = args[++i];
    else if (street === null) street = args[i];
    else if (zip === null) zip = args[i];
    else if (lat === null) lat = parseFloat(args[i]);
    else if (lng === null) lng = parseFloat(args[i]);
    else if (ppsf === null) ppsf = parseFloat(args[i]);
  }
  if (propsFile) {
    const list = JSON.parse(fs.readFileSync(propsFile, 'utf8'));
    const hit = list.find(r => street && (r.street || '').toLowerCase().includes(street.toLowerCase()));
    if (!hit) { console.error('no property matches:', street); process.exit(1); }
    street = hit.street; zip = hit.zip; lat = hit.latitude; lng = hit.longitude;
    ppsf = hit.pricePerSqft ?? (hit.price && hit.sqft ? Math.round(hit.price / hit.sqft) : null);
  }
  if (!zip) { console.error('usage: node comps-redfin.js <address> <zip> [lat] [lng] [ppsf] | --from properties.json <street>'); process.exit(1); }
  const browser = await puppeteer.launch({
    headless: false, defaultViewport: null,
    userDataDir: path.join(__dirname, 'user_data'),
    args: ['--start-maximized', '--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });
  const page = await browser.newPage();
  try {
    await page.goto('https://www.redfin.com/', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
    await sleep(4000);
    console.log(`fetching Redfin sold comps for ${street} ${zip} (${lat}, ${lng})...`);
    const res = await redfinSoldComps(page, { zip, lat, lng, ppsf });
    if (res.err) {
      console.log('ERR:', res.err);
      fs.writeFileSync('comps_redfin_out.json', JSON.stringify({ err: res.err }, null, 1));
      process.exitCode = 1;
      return;
    }
    console.log(`Redfin sold comps — ${res.total} validated nearby, showing ${res.comps.length}:`);
    for (const c of res.comps) {
      console.log(`  ${c.street} | $${c.price.toLocaleString()} | ${c.beds ?? '?'}bd/${c.baths ?? '?'}ba ${c.area}sqft | $${c.ppsf}/sqft | sold ${c.soldDate} | ${c.dist != null ? c.dist + 'mi' : '?'}`);
    }
    fs.writeFileSync('comps_redfin_out.json', JSON.stringify(res.comps, null, 1));
    process.exit(0); // browser.close() can hang on lingering requests — exit cleanly
  } finally {
    await browser.close().catch(() => {});
  }
}

if (require.main === module) main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
module.exports = { redfinSoldComps, parseCsv, zipRegionId };
