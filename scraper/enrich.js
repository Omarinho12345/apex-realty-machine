#!/usr/bin/env node
// enrich.js — property enrichment for the brief pipeline: detail-page data + real sold comps.
//   node enrich.js <zpid|url> [--out DIR] [--photos DIR] [--headless]
//   node enrich.js --from properties_<CITY>_<ST>.json <street-substring>
//
// Extracts from the homedetails SSR payload: resoFacts (year built, parking...),
// zestimate/rent, price change (prior price), last sold, taxes, HOA, description,
// photos, interest signals. Then pulls REAL SOLD COMPs via the search API (zip-level).
// Uses the warm browser session (same as scraper-v2) — never bare node-fetch (PX blocks it).
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs');
const path = require('path');

puppeteer.use(StealthPlugin());
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let pagePh = []; // price-history XHR captures (sold PDPs) — read+cleared by fetchSoldComps

// ---- extraction from SSR payload (pure function — offline-testable) ----
// expectedZpid: when given (comp lookups), pick the cache node for THAT property —
// PDP caches contain similar-home nodes and the first property node isn't always the subject.
function extractFromSSR(nextData, expectedZpid = null) {
  const cp = nextData?.props?.pageProps?.componentProps || {};
  let cache = null;
  try { cache = typeof cp.gdpClientCache === 'string' ? JSON.parse(cp.gdpClientCache) : cp.gdpClientCache; } catch {}
  if (!cache) return null;
  const want = expectedZpid != null ? String(expectedZpid) : null;
  let prop = null;
  for (const k of Object.keys(cache)) {
    const v = cache[k];
    if (v && typeof v === 'object' && v.property && v.property.zpid) {
      if (want && String(v.property.zpid) === want) { prop = v.property; break; }
      if (!prop) prop = v.property; // fallback: first property node (subject pages)
    }
  }
  if (!prop) return null;
  const rf = prop.resoFacts || {};
  const photoUrls = [];
  const photoCaps = {}; // url → caption, collected across ALL sources (strings carry no caption)
  const CAPTION_FILTER = /concept|render|floor\s?plan|virtual tour|artist/i;
  const largestUrl = (p) => {
    // prefer the biggest variant in mixedSources, then explicit url
    const ms = p?.mixedSources;
    const jpeg = ms?.jpeg || ms?.webp || [];
    if (Array.isArray(jpeg) && jpeg.length) {
      const sorted = [...jpeg].sort((a, b) => (b.width || 0) - (a.width || 0));
      if (sorted[0]?.url) return sorted[0].url;
    }
    return typeof p?.url === 'string' && p.url.startsWith('http') ? p.url
         : typeof p?.highRes === 'string' && p.highRes.startsWith('http') ? p.highRes : null;
  };
  const allSources = [prop.originalPhotos, prop.responsivePhotos, prop.carouselPhotos];
  // pass 1: index captions from object entries so string-only entries can be checked too
  for (const src of allSources) {
    if (!Array.isArray(src)) continue;
    for (const p of src) {
      if (typeof p !== 'object' || p == null) continue;
      const u = largestUrl(p);
      if (u && typeof p.caption === 'string') photoCaps[u] = p.caption;
    }
  }
  for (const src of allSources) {
    if (!Array.isArray(src)) continue;
    for (const p of src) {
      if (typeof p === 'string') {
        // string entries have no caption — but the same URL may carry one in another source
        if (photoCaps[p] && CAPTION_FILTER.test(photoCaps[p])) continue;
        if (!photoUrls.includes(p)) photoUrls.push(p);
        continue;
      }
      if (typeof p.caption === 'string' && CAPTION_FILTER.test(p.caption)) continue; // marketing renders out
      const u = largestUrl(p);
      if (u && !photoUrls.includes(u)) photoUrls.push(u);
    }
    if (photoUrls.length >= 8) break;
  }
  if (!photoUrls.length && typeof prop.hiResImageLink === 'string') photoUrls.push(prop.hiResImageLink);

  // best-effort flood/climate risk extraction (Zillow surfaces FEMA zones on some pages)
  let floodZone = null, climateNote = null;
  const hunt = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 4) return;
    for (const k of Object.keys(o)) {
      const kl = k.toLowerCase();
      if (/flood|fema/i.test(kl)) {
        const v = typeof o[k] === 'string' || typeof o[k] === 'number' ? o[k] : null;
        if (v && !floodZone) floodZone = String(v);
      }
      if (/climate|environmental/i.test(kl) && !climateNote) {
        const v = o[k];
        if (typeof v === 'string' && v.length < 200) climateNote = v;
      }
      if (typeof o[k] === 'object') hunt(o[k], depth + 1);
    }
  };
  hunt(prop, 0);

  // priceHistory hunt — sold PDPs carry the sale record in the SSR cache (event:"Sold")
  let priceHistory = null;
  const huntPH = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 6 || priceHistory) return;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (Array.isArray(v) && v.length >= 1 &&
          v.every(e => e && typeof e === 'object' && ('price' in e) && ('date' in e || 'dateString' in e)) &&
          v.some(e => /sold/i.test(e.event || ''))) { priceHistory = v; return; }
      if (v && typeof v === 'object') huntPH(v, depth + 1);
    }
  };
  huntPH(cache, 0);
  const phSold = (priceHistory || []).filter(e => /sold/i.test(e.event || ''));
  const lastSoldEvt = phSold.length ? phSold[phSold.length - 1] : null;

  return {
    floodZone,
    climateNote,
    zpid: prop.zpid,
    url: prop.hdpUrl || null,
    street: prop.streetAddress || null,
    city: prop.city || null,
    state: prop.state || null,
    zip: prop.zipcode || null,
    latitude: prop.latitude, longitude: prop.longitude,
    price: prop.price ?? null,
    beds: prop.bedrooms ?? rf.bedrooms ?? null,
    baths: prop.bathrooms ?? rf.bathrooms ?? null,
    sqft: prop.livingArea ?? prop.livingAreaValue ?? null,
    lotSize: prop.lotSize ?? rf.lotSize ?? null,
    pricePerSqft: rf.pricePerSquareFoot ?? (prop.price && prop.livingArea ? Math.round(prop.price / prop.livingArea) : null),
    homeType: rf.propertySubType?.[0] ?? prop.homeType ?? null,
    homeStatus: prop.homeStatus ?? null,
    yearBuilt: rf.yearBuilt ?? null,
    parking: {
      capacity: rf.parkingCapacity ?? null,
      garage: rf.garageParkingCapacity ?? null,
      carport: rf.carportParkingCapacity ?? null,
      hasGarage: rf.hasGarage ?? null,
      hasCarport: rf.hasCarport ?? null,
      features: rf.parkingFeatures ?? null,
    },
    zestimate: prop.zestimate ?? null,
    rentZestimate: prop.rentZestimate ?? null,
    daysOnZillow: prop.daysOnZillow ?? null,
    timeOnZillow: prop.timeOnZillow ?? null,
    datePosted: prop.datePosted ?? null,
    priorPrice: prop.priceChange ?? null,
    priorPriceDate: prop.priceChangeDateString ?? prop.priceChangeDate ?? null,
    lastSoldPrice: prop.lastSoldPrice ?? lastSoldEvt?.price ?? null,
    lastSoldDate: prop.dateSoldString ?? lastSoldEvt?.date ?? null,
    propertyTaxRatePct: prop.propertyTaxRate ?? null,
    annualTax: prop.taxHistory?.at(-1)?.taxes ?? null,   // real public-record taxes when the page provides them
    monthlyHoaFee: prop.monthlyHoaFee ?? null,
    mlsId: prop.mlsid ?? null,
    listingProvider: prop.listingProvider ?? null,
    description: prop.description ?? null,
    whatILove: prop.whatILove ?? null,
    pageViewCount: prop.pageViewCount ?? null,
    favoriteCount: prop.favoriteCount ?? null,
    sellingSoon: prop.sellingSoon ?? null,
    photos: photoUrls,
    photoCaps: Object.keys(photoCaps).length ? photoCaps : undefined,
  };
}

// Wait out a PerimeterX block (visible window — human solves the press-and-hold captcha).
// Returns 'clean' (never blocked), 'cleared' (was blocked, now fine), or false (still blocked).
const waitPastBlock = async (page, timeoutMs = 300000) => {
  const isDenied = () => Promise.race([
    page.evaluate(() => document.title.includes('denied')).catch(() => true),
    sleep(3000).then(() => true),
  ]);
  if (!(await isDenied())) return 'clean';
  console.log('Zillow block detected — 🧩 solve the captcha in the Chrome window (waiting up to ' + Math.round(timeoutMs / 60000) + ' min)...');
  const steps = Math.ceil(timeoutMs / 2000);
  for (let i = 0; i < steps; i++) {
    await sleep(2000);
    if (!(await isDenied())) { console.log('  captcha cleared — continuing'); return 'cleared'; }
  }
  return false;
};

// ---- sold comps: TWO-PHASE (search API finds candidates, PDP SSR provides the price) ----
// Phase 1 — search API with the exact isRecentlySold filterState Zillow's own
//   /homes/recently_sold/ page sends (status/soldInLast are silently ignored — audit-2 bug).
//   Search results carry address/area/latLong/homeInfo.dateSold but NO sold price
//   (price:"", soldPrice:"", no priceHistory) — proven by live raw dump 2026-08-21.
// Phase 2 — for the closest candidates, load each homedetails page and read the REAL
//   sold price/date from the SSR (lastSoldPrice / dateSoldString via extractFromSSR).
//   Never fabricate: comps without a resolvable price are skipped, not estimated.
// Set ENRICH_DEBUG_RAW=1 to also dump the first raw search records to probe_raw_dump.json.
async function fetchSoldComps(page, lat, lng, ppsf, debugRaw) {
  const search = await page.evaluate(async (subjectLat, subjectLng, wantRaw) => {
    const D = 0.1; // ~7mi box — closest pool is often undisclosed-price investor sales, so widen + paginate
    const seen = new Set();
    const out = [];
    let total = null, firstList = null, firstMap = [];
    for (let pageNo = 1; pageNo <= 3; pageNo++) {
      const body = {
        searchQueryState: {
          pagination: { currentPage: pageNo }, isMapVisible: true,
          mapBounds: { west: subjectLng - D, east: subjectLng + D, south: subjectLat - D, north: subjectLat + D },
          regionSelection: null,
          filterState: {
            sortSelection: { value: 'globalrelevanceex' },
            isForSaleByAgent: { value: false }, isForSaleByOwner: { value: false },
            isNewConstruction: { value: false }, isComingSoon: { value: false },
            isAuction: { value: false }, isForSaleForeclosure: { value: false },
            isRecentlySold: { value: true },
          },
          isListVisible: true,
        },
        wants: { cat1: ['listResults', 'mapResults'] }, requestId: 23, isDebugRequest: false,
      };
      const r = await fetch('/async-create-search-page-state', {
        method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!r.ok) { if (pageNo === 1) return { __err: 'HTTP ' + r.status }; break; }
      const j = await r.json();
      total = j?.cat1?.searchResults?.totalResultCount ?? total;
      const list = j?.cat1?.searchResults?.listResults || [];
      if (pageNo === 1) { firstList = list; firstMap = j?.cat1?.searchResults?.mapResults || []; }
      let added = 0;
      for (const x of list) {
        if (!x.zpid || !x.addressStreet) continue; // skip stats/aggregate cards
        if (x.statusType !== 'SOLD' && !/sold/i.test(x.statusText || '')) continue;
        if (seen.has(String(x.zpid))) continue;
        seen.add(String(x.zpid));
        const hi = x.hdpData?.homeInfo || {};
        out.push({
          zpid: x.zpid, street: x.addressStreet, city: x.addressCity, zip: x.addressZipcode,
          beds: x.beds ?? null, baths: x.baths ?? null, area: x.area ?? null,
          soldDateEpoch: hi.dateSold ?? null,
          statusType: x.statusType ?? null, statusText: x.statusText ?? null,
          lat: x.latLong?.latitude ?? null, lng: x.latLong?.longitude ?? null,
          detailUrl: x.detailUrl || `https://www.zillow.com/homedetails/${x.zpid}_zpid/`,
        });
        added++;
      }
      if (!list.length || !added) break;
      if (pageNo < 3) await new Promise(r2 => setTimeout(r2, 15000)); // pace search pages
    }
    const mapSold = (Array.isArray(firstMap) ? firstMap : []).filter(m => m && (m.statusType === 'SOLD' || /sold/i.test(m.statusText || '')) && m.zpid && m.addressStreet);
    return { out, total, raw: wantRaw && firstList ? firstList.slice(0, 2) : null, rawMap: wantRaw ? mapSold.slice(0, 2) : null };
  }, lat, lng, !!debugRaw);
  if (search.__err) return { err: search.__err };
  if (process.env.ENRICH_DEBUG_RAW === '1') console.log(`  search: total=${search.total} candidates=${(search.out || []).length}`);
  if (process.env.ENRICH_DEBUG_RAW === '1' && Array.isArray(search.rawMap) && search.rawMap.length) {
    fs.writeFileSync(path.join(__dirname, 'probe_map_dump.json'), JSON.stringify(search.rawMap, null, 1));
    for (const m of search.rawMap) {
      console.log('  MAP record:', m.addressStreet, '| price:', JSON.stringify(m.price), '| unformattedPrice:', JSON.stringify(m.unformattedPrice), '| soldPrice:', JSON.stringify(m.soldPrice), '| soldDate:', JSON.stringify(m.soldDate), '| homeInfo.dateSold:', m.hdpData?.homeInfo?.dateSold ?? null);
    }
  }
  const candidates = search.out || [];
  if (!candidates.length) return { err: 'no sold records returned' };

  // closest candidates first — proximity is comp credibility
  const miles = (a, b) => {
    if (a == null || b == null) return null;
    const R = 3958.8, dLat = (b[0] - a[0]) * Math.PI / 180, dLng = (b[1] - a[1]) * Math.PI / 180;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * Math.PI / 180) * Math.cos(b[0] * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  };
  candidates.sort((p, q) => (miles([lat, lng], [p.lat, p.lng]) ?? 99) - (miles([lat, lng], [q.lat, q.lng]) ?? 99));

  const comps = [];
  let noPriceStreak = 0;
  for (const c of candidates.slice(0, 15)) {
    await sleep(12000); // pace — page loads count against the limiter
    pagePh = []; // only look at the CURRENT page's price-history XHR
    try {
      await page.goto(c.detailUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      const bs = await waitPastBlock(page, 120000);
      if (!bs) { console.log('  comp still blocked — skipping', c.street); continue; }
      if (bs === 'cleared') { await page.goto(c.detailUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }); await sleep(3000); }
      await sleep(4000); // let the price-history XHR fire
      // scroll to trigger lazy sections (price history / similar homes) — sold PDP SSR carries NO price
      for (let i = 0; i < 8; i++) { await page.evaluate(() => window.scrollBy(0, 1200)).catch(() => {}); await sleep(500); }
      await sleep(2500);
      // DOM price extraction — Zillow renders "Sold $X" client-side (header + price-history rows)
      const domPrice = await page.evaluate(() => {
        const txt = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();
        const parse = (s) => { const n = Number((s || '').replace(/[^0-9]/g, '')); return n > 0 ? n : null; };
        // 0) visible text: "Sold $535,000" (line-local; avoids Zestimate false positives)
        const it = document.body.innerText || '';
        const m0 = it.match(/(?:sold|sale price)[^\n$]*\$\s?([\d,]+)/i);
        if (m0) { const n = parse(m0[1]); if (n) return { price: n, src: 'innerText' }; }
        for (const sel of ['[data-testid="price"]', '[data-testid="sold-price"]', '.ds-price', '[data-testid="price-label"]']) {
          const el = document.querySelector(sel);
          if (el) { const n = parse(txt(el)); if (n) return { price: n, src: sel }; }
        }
        const headings = [...document.querySelectorAll('h2, h3, h4')].filter(h => /price history/i.test(txt(h)));
        for (const h of headings) {
          const table = h.closest('section') || h.parentElement;
          const rows = table ? [...table.querySelectorAll('tr, li')] : [];
          for (const r of rows) {
            const t = txt(r);
            const m = t.match(/\$\s?([\d,]+)/);
            if (m && /sold/i.test(t)) { const n = parse(m[1]); if (n) return { price: n, src: 'ph-row' }; }
          }
        }
        return null;
      }).catch(() => null);
      const ssr = await page.evaluate(() => {
        const el = document.getElementById('__NEXT_DATA__');
        return el ? JSON.parse(el.textContent) : null;
      }).catch(() => null);
      if (process.env.ENRICH_DEBUG_RAW === '1' && ssr) {
        fs.writeFileSync(path.join(__dirname, 'probe_ssr_dump.json'), JSON.stringify(ssr, null, 1));
        const cp = ssr?.props?.pageProps?.componentProps || {};
        let cache = null; try { cache = typeof cp.gdpClientCache === 'string' ? JSON.parse(cp.gdpClientCache) : cp.gdpClientCache; } catch {}
        const node = cache ? Object.values(cache).find(v => v?.property && String(v.property.zpid) === String(c.zpid)) : null;
        const p = node?.property || {};
        console.log(`  SSR-DUMP → probe_ssr_dump.json | ${c.street} | node zpid: ${p.zpid ?? 'NONE'} | prop keys: ${Object.keys(p).join(',')}`);
        console.log(`  SSR price fields: price=${JSON.stringify(p.price)} lastSoldPrice=${JSON.stringify(p.lastSoldPrice)} soldPrice=${JSON.stringify(p.soldPrice)} dateSoldString=${JSON.stringify(p.dateSoldString)} priceHistory=${Array.isArray(p.priceHistory) ? p.priceHistory.length : 'none'}`);
      }
      const rec = ssr ? extractFromSSR(ssr, c.zpid) : null;
      if (!rec) { console.log('  no SSR data — skipping', c.street); continue; }
      // price: SSR (zpid-matched, incl. cache priceHistory) → price-history XHR → rendered DOM → skip, never fabricate
      let price = rec.lastSoldPrice ?? rec.price ?? null;
      let area = rec.sqft ?? c.area ?? null;
      let soldDate = rec.lastSoldDate ?? (c.soldDateEpoch ? new Date(c.soldDateEpoch).toLocaleDateString('en-US') : null);
      if (!price) {
        const phEvt = pagePh.find(e => e.zpid === c.zpid || (e.street && c.street && String(e.street).toLowerCase() === String(c.street).toLowerCase()));
        if (phEvt) { price = phEvt.price; area = area ?? phEvt.area; soldDate = soldDate ?? phEvt.soldDate; }
      }
      if (!price && domPrice) { price = domPrice.price; console.log(`  DOM price (${domPrice.src}): $${price.toLocaleString()}`); }
      if (!price || price <= 0 || !area || area <= 0) {
        noPriceStreak++;
        console.log(`  no sale price/area — skipping ${c.street} (price=${price}, area=${area})`);
        if (noPriceStreak >= 3) { console.log('  …3+ consecutive undisclosed sales — non-disclosure market, bailing to fallback'); break; }
        continue;
      }
      noPriceStreak = 0;
      const dist = miles([lat, lng], [c.lat, c.lng]);
      if (dist != null && dist > 5) { console.log(`  too far (${dist.toFixed(1)}mi) — skipping`, c.street); continue; }
      comps.push({
        street: c.street, city: c.city, zip: c.zip,
        price, beds: rec.beds ?? c.beds, baths: rec.baths ?? c.baths, area,
        ppsf: Math.round(price / area),
        soldDate, statusType: c.statusType, statusText: c.statusText,
        lat: c.lat, lng: c.lng,
      });
      console.log(`  ✅ comp ${comps.length}: ${c.street} | $${price.toLocaleString()} | ${area}sqft | $${Math.round(price / area)}/sqft | sold ${soldDate}${dist != null ? ' | ' + dist.toFixed(1) + 'mi' : ''}`);
      if (comps.length >= 5) break;
    } catch (e) { console.log('  comp detail failed:', c.street, '-', e.message); }
  }
  if (!comps.length) return { err: 'no comps with resolvable sold prices (search API omits sold price; detail-page lookups failed)', raw: search.raw };
  comps.sort((a, b) => (Math.abs(a.ppsf - ppsf) - Math.abs(b.ppsf - ppsf)));
  return { comps: comps.slice(0, 5), raw: search.raw };
}

async function main() {
  const args = process.argv.slice(2);
  const opts = { out: '.', photosDir: null, headless: false };
  let target = null, propsFile = null, streetSub = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out') opts.out = args[++i];
    else if (args[i] === '--photos') opts.photosDir = args[++i];
    else if (args[i] === '--headless') opts.headless = true;
    else if (args[i] === '--from') propsFile = args[++i];
    else if (target === null) target = args[i];
  }
  if (propsFile) {
    const list = JSON.parse(fs.readFileSync(propsFile, 'utf8'));
    streetSub = target;
    const hit = list.find(r => streetSub && (r.street || '').toLowerCase().includes(streetSub.toLowerCase()));
    if (!hit) { console.error('no property matches:', streetSub); process.exit(1); }
    target = hit.url || `https://www.zillow.com/homedetails/${hit.zpid}_zpid/`;
  }
  if (!target) { console.error('usage: node enrich.js <zpid|url> | --from properties.json <street>'); process.exit(1); }
  if (!/^https?:/.test(target)) target = `https://www.zillow.com/homedetails/${target}_zpid/`;

  const browser = await puppeteer.launch({
    headless: opts.headless, defaultViewport: null,
    userDataDir: path.join(__dirname, 'user_data'),
    args: ['--start-maximized', '--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });
  const page = await browser.newPage();
  // Capture the page's own comps/price-history XHRs (Zillow-scoped to this property) as
  // a preferred comps source — works even when the search API is rate-limited.
  const pageComps = [];
  page.on('response', async (res) => {
    const u = res.url();
    const ct = res.headers()['content-type'] || '';
    if (ct.includes('json') && !/collector|px-cloud|analytics|sentry/i.test(u) && /pricehistory|comps|similar|sold/i.test(u)) {
      try {
        const body = await res.text();
        if (process.env.ENRICH_DEBUG_RAW === '1') console.log('  XHR:', u.slice(0, 160));
        let phArr = null;
        // source 1: dedicated price-history endpoint
        if (/pricehistor/i.test(u)) {
          try {
            const j = JSON.parse(body);
            phArr = j?.priceHistory || j?.data?.priceHistory || (Array.isArray(j) ? j : null);
          } catch {}
        }
        // source 2: GraphQL persisted queries — generic scan for a priceHistory-shaped array
        // (sold PDPs fetch the sale record via /graphql/ — URL carries no "pricehistory" marker)
        if (!phArr && /graphql/i.test(u)) {
          try {
            const j = JSON.parse(body);
            if (process.env.ENRICH_DEBUG_RAW === '1') {
              fs.appendFileSync(path.join(__dirname, 'probe_graphql.log'), 'URL: ' + u + '\nBODY: ' + body + '\n---\n');
            }
            const scan = (o, depth) => {
              if (!o || typeof o !== 'object' || depth > 5 || phArr) return;
              if (Array.isArray(o)) {
                if (o.length && o.every(e => e && typeof e === 'object' && ('price' in e) && ('date' in e || 'dateString' in e)) && o.some(e => /sold/i.test(e.event || ''))) { phArr = o; return; }
                for (const e of o.slice(0, 10)) scan(e, depth + 1);
                return;
              }
              for (const k of Object.keys(o)) scan(o[k], depth + 1);
            };
            scan(j, 0);
            // object-shaped sale record (e.g. lastSoldListing: {price, dateSoldString, ...})
            if (!phArr) {
              const findObj = (o, depth) => {
                if (!o || typeof o !== 'object' || depth > 6 || phArr) return;
                if (Array.isArray(o)) { for (const e of o.slice(0, 10)) findObj(e, depth + 1); return; }
                const keys = Object.keys(o);
                const hasPrice = keys.some(k => /^(price|lastSoldPrice|soldPrice)$/i.test(k));
                const hasDate = keys.some(k => /^(dateSold|dateSoldString|lastSoldDate|dateString)$/i.test(k));
                if (hasPrice && hasDate) { phArr = [o]; return; }
                for (const k of keys) findObj(o[k], depth + 1);
              };
              findObj(j, 0);
            }
          } catch {}
        }
        if (phArr && phArr.length) {
          let evt = [...phArr].reverse().find(e => e && /sold/i.test(e.event || ''));
          if (!evt && phArr.length === 1 && !('event' in phArr[0])) evt = phArr[0];
          if (evt) {
            const num2 = (v) => {
              if (typeof v === 'number' && isFinite(v)) return v;
              if (typeof v === 'string' && v.trim()) { const n = Number(v.replace(/[^0-9.-]/g, '')); return isFinite(n) ? n : null; }
              return null;
            };
            const pr = num2(evt.price);
            if (pr) {
              pagePh.push({
                zpid: evt.zpid ?? null,
                street: evt.addressStreet ?? evt.streetAddress ?? null,
                price: pr,
                area: num2(evt.area ?? evt.livingArea) ?? null,
                beds: evt.beds ?? null, baths: evt.baths ?? null,
                ppsf: num2(evt.pricePerSquareFoot) ?? null,
                soldDate: evt.date ?? evt.dateString ?? null,
              });
            }
          }
        }
        if (/(comparableSales|compList|similarHomes|recentlySold)/i.test(body)) {
          const j = JSON.parse(body);
          const list = j?.comps || j?.similarHomes || j?.comparableSales || j?.results || [];
          if (Array.isArray(list) && list.length) {
            for (const c of list) {
              const num = (v) => {
                if (typeof v === 'number' && isFinite(v)) return v;
                if (typeof v === 'string' && v.trim()) { const n = Number(v.replace(/[^0-9.-]/g, '')); return isFinite(n) ? n : null; }
                return null;
              };
              const ph = Array.isArray(c.priceHistory) ? c.priceHistory : [];
              const phSold = ph.filter(p => /sold/i.test(p.event || ''));
              const phLast = phSold.length ? phSold[phSold.length - 1] : null;
              const price = num(phLast?.price) ?? num(c.unformattedPrice) ?? num(c.price) ?? null;
              const area = num(c.area) ?? num(c.livingArea) ?? null;
              if (price && area) {
                pageComps.push({
                  street: c.addressStreet ?? c.streetAddress ?? '—',
                  city: c.addressCity ?? c.city,
                  price, beds: c.beds, baths: c.baths, area,
                  ppsf: num(c.pricePerSquareFoot) ?? Math.round(price / area),
                  soldDate: phLast?.date ?? c.soldDate ?? c.dateSoldString ?? c.dateSold ?? null,
                  statusType: c.statusType ?? null, statusText: c.statusText ?? null,
                });
              }
            }
          }
        }
      } catch {}
    }
  });
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await sleep(4000);
    // If blocked, WAIT for the human to solve the captcha (visible window) — don't bail instantly.
    // Timeout-guarded: page.evaluate can hang forever on a PX-blocked page.
    const blockState = await waitPastBlock(page);
    if (!blockState) { console.error('still blocked after 5 min — retry later'); await browser.close(); process.exit(2); }
    if (blockState === 'cleared') {
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 90000 }); // fresh load past the challenge
      await sleep(4000);
    }

    const ssr = await page.evaluate(() => {
      const el = document.getElementById('__NEXT_DATA__');
      return el ? JSON.parse(el.textContent) : null;
    });
    const rec = extractFromSSR(ssr);
    if (!rec) { console.error('could not extract property data from page'); await browser.close(); process.exit(1); }

    // scroll to trigger lazy sections (similar homes / price history)
    for (let i = 0; i < 8; i++) { await page.evaluate(() => window.scrollBy(0, 1200)).catch(() => {}); await sleep(600); }
    await sleep(3000);

    // sold comps: prefer the page's own Zillow-scoped comps (validated), else search API with retry
    const validated = pageComps.filter(c => c.soldDate && c.price > 0 && c.area > 0 && c.ppsf);
    if (validated.length >= 3) {
      validated.sort((a, b) => (Math.abs(a.ppsf - rec.pricePerSqft) - Math.abs(b.ppsf - rec.pricePerSqft)));
      rec.comps = validated.slice(0, 5);
      console.log(`  comps from page data (${rec.comps.length})`);
    } else {
      let sold = { err: 'no attempt' };
      for (let attempt = 1; attempt <= 3 && sold.err; attempt++) {
        sold = await fetchSoldComps(page, rec.latitude, rec.longitude, rec.pricePerSqft, process.env.ENRICH_DEBUG_RAW === '1');
        if (sold.raw) {
          fs.writeFileSync(path.join(opts.out, 'probe_raw_dump.json'), JSON.stringify(sold.raw, null, 1));
          console.log(`  RAW DUMP → ${path.join(opts.out, 'probe_raw_dump.json')} (${sold.raw.length} records)`);
          for (const x of sold.raw.slice(0, 2)) {
            console.log('  keys:', Object.keys(x).join(','));
            console.log('  price:', JSON.stringify(x.price), '| unformattedPrice:', JSON.stringify(x.unformattedPrice), '| soldPrice:', JSON.stringify(x.soldPrice), '| soldDate:', JSON.stringify(x.soldDate), '| ppsf:', JSON.stringify(x.pricePerSquareFoot), '| status:', x.statusType, x.statusText);
            console.log('  priceHistory:', JSON.stringify((x.priceHistory || []).slice(-4)));
            console.log('  hdp.homeInfo:', JSON.stringify({ price: x.hdpData?.homeInfo?.price, lastSoldPrice: x.hdpData?.homeInfo?.lastSoldPrice, lastSoldDate: x.hdpData?.homeInfo?.lastSoldDate, homeStatus: x.hdpData?.homeInfo?.homeStatus }));
          }
        }
        if (sold.err) {
          console.log(`  comps attempt ${attempt}/3: ${sold.err}`);
          const transient = /HTTP|no sold records/.test(sold.err);
          if (!transient) break; // deterministic data outcome — retrying the same pool won't change it
          if (attempt < 3) await sleep(45000 * attempt); // 45s, 90s backoff
        }
      }
      rec.comps = sold.comps || [];
      if (sold.err) console.log('  comps note:', sold.err);
      // Redfin fallback — Texas is a non-disclosure state: Zillow has no sold prices there,
      // Redfin surfaces MLS-reported sold prices publicly. Same QA contract (price/ppsf/soldDate).
      if (!rec.comps.length) {
        console.log('  Zillow comps empty — falling back to Redfin…');
        try {
          await page.goto('https://www.redfin.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await sleep(3000);
          const rf = require('./comps-redfin');
          const rres = await rf.redfinSoldComps(page, { zip: rec.zip, lat: rec.latitude, lng: rec.longitude, ppsf: rec.pricePerSqft });
          if (rres.comps && rres.comps.length) {
            rec.comps = rres.comps.map(c => ({ ...c, statusType: 'SOLD', statusText: c.statusText || 'Sold' }));
            console.log(`  ✅ ${rec.comps.length} comps from Redfin (${rres.total} validated in ${rec.zip})`);
            for (const c of rec.comps) console.log(`    ${c.street} | $${c.price.toLocaleString()} | ${c.beds ?? '?'}bd ${c.area}sqft | $${c.ppsf}/sqft | sold ${c.soldDate} | ${c.dist != null ? c.dist + 'mi' : '?'}`);
          } else {
            console.log('  Redfin:', rres.err || 'no comps');
          }
        } catch (e) { console.log('  Redfin fallback failed:', e.message); }
      }
    }

    fs.mkdirSync(opts.out, { recursive: true });
    const outFile = path.join(opts.out, `enriched_${rec.zpid}.json`);
    fs.writeFileSync(outFile, JSON.stringify(rec, null, 1));
    console.log(`✅ enriched ${rec.street}, ${rec.city} ${rec.zip} → ${outFile}`);
    console.log(`  $${rec.price?.toLocaleString()} | ${rec.beds}bd/${rec.baths}ba ${rec.sqft}sqft | built ${rec.yearBuilt} | zest $${rec.zestimate?.toLocaleString()} | DOM ${rec.daysOnZillow}`);
    console.log(`  prior: $${rec.priorPrice?.toLocaleString() ?? 'n/a'} | last sold: $${rec.lastSoldPrice?.toLocaleString() ?? 'n/a'} ${rec.lastSoldDate ?? ''} | photos: ${rec.photos.length}`);
    console.log(`  comps (${rec.comps.length}):`);
    for (const c of rec.comps) console.log(`    ${c.street} | $${c.price?.toLocaleString()} | ${c.beds}bd ${c.area}sqft | $${c.ppsf}/sqft | sold ${c.soldDate ?? '?'}`);

    if (opts.photosDir && rec.photos.length) {
      fs.mkdirSync(opts.photosDir, { recursive: true });
      let n = 0;
      for (const u of rec.photos.slice(0, 6)) {
        try {
          const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' } });
          if (r.ok) {
            const buf = Buffer.from(await r.arrayBuffer());
            fs.writeFileSync(path.join(opts.photosDir, `${rec.zpid}_${n}.jpg`), buf);
            n++;
          }
        } catch {}
        await sleep(400);
      }
      console.log(`  downloaded ${n} photos → ${opts.photosDir}`);
    }
  } catch (e) {
    console.error('FATAL:', e.message);
    process.exit(1);
  } finally {
    await browser.close().catch(() => {});
  }
}

// offline self-test mode: parse a saved __NEXT_DATA__ file
if (process.argv[2] === '--test-parse') {
  const raw = fs.readFileSync(process.argv[3], 'utf8');
  const rec = extractFromSSR(JSON.parse(raw));
  if (!rec) { console.error('PARSE FAILED'); process.exit(1); }
  console.log('PARSE OK:', JSON.stringify({ street: rec.street, price: rec.price, beds: rec.beds, baths: rec.baths, sqft: rec.sqft, yearBuilt: rec.yearBuilt, zestimate: rec.zestimate, rentZestimate: rec.rentZestimate, dom: rec.daysOnZillow, photos: rec.photos.length, ppsf: rec.pricePerSqft, taxRate: rec.propertyTaxRatePct, annualTaxEst: rec.annualTaxEstimate, parking: rec.parking, priorPrice: rec.priorPrice, lastSold: rec.lastSoldPrice, description: (rec.description || '').slice(0, 80) }, null, 1));
} else {
  main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
}
