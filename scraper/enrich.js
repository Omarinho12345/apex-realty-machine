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

// ---- extraction from SSR payload (pure function — offline-testable) ----
function extractFromSSR(nextData) {
  const cp = nextData?.props?.pageProps?.componentProps || {};
  let cache = null;
  try { cache = typeof cp.gdpClientCache === 'string' ? JSON.parse(cp.gdpClientCache) : cp.gdpClientCache; } catch {}
  if (!cache) return null;
  let prop = null;
  for (const k of Object.keys(cache)) {
    const v = cache[k];
    if (v && typeof v === 'object' && v.property && v.property.zpid) { prop = v.property; break; }
  }
  if (!prop) return null;
  const rf = prop.resoFacts || {};
  const photoUrls = [];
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
  for (const src of [prop.originalPhotos, prop.responsivePhotos, prop.carouselPhotos]) {
    if (!Array.isArray(src)) continue;
    for (const p of src) {
      if (typeof p === 'string') { photoUrls.push(p); continue; }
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
    lastSoldPrice: prop.lastSoldPrice ?? null,
    lastSoldDate: prop.dateSoldString ?? null,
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
  };
}

// ---- sold comps via the search API (run inside the page session) ----
// STRICT: real sold comps only — tight bounds around the subject, sold status filter,
// and every comp MUST carry a sold date (absence = active listing = reject the whole set).
async function fetchSoldComps(page, zip, lat, lng, ppsf) {
  const res = await page.evaluate(async (subjectLat, subjectLng, targetPpsf) => {
    const D = 0.045; // ~3 miles box
    const body = {
      searchQueryState: {
        pagination: { currentPage: 1 }, isMapVisible: true,
        mapBounds: { west: subjectLng - D, east: subjectLng + D, south: subjectLat - D, north: subjectLat + D },
        regionSelection: null,
        filterState: {
          sortSelection: { value: 'globalrelevanceex' },
          isAllHomes: { value: true }, status: { value: 'recentlySold' }, soldInLast: { value: '1y' },
        },
        isListVisible: true,
      },
      wants: { cat1: ['listResults'] }, requestId: 23, isDebugRequest: false,
    };
    const r = await fetch('/async-create-search-page-state', {
      method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!r.ok) return { err: 'HTTP ' + r.status };
    const j = await r.json();
    const list = j?.cat1?.searchResults?.listResults || [];
    return list.map(x => ({
      street: x.addressStreet, city: x.addressCity, zip: x.addressZipcode,
      price: x.unformattedPrice ?? x.price, beds: x.beds, baths: x.baths,
      area: x.area, ppsf: x.pricePerSquareFoot ?? (x.area ? Math.round((x.unformattedPrice ?? 0) / x.area) : null),
      soldDate: x.soldDate ?? x.dateSoldString ?? x.dateSold ?? null,
      lat: x.latLong?.latitude, lng: x.latLong?.longitude,
    }));
  }, lat, lng, ppsf);
  if (res.err) return { err: res.err };

  // VALIDATION — reject anything that isn't a provable recent sale near the subject
  const miles = (a, b) => { // haversine
    if (a == null || b == null) return null;
    const R = 3958.8, dLat = (b[0] - a[0]) * Math.PI / 180, dLng = (b[1] - a[1]) * Math.PI / 180;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * Math.PI / 180) * Math.cos(b[0] * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  };
  const valid = res.filter(c =>
    c.soldDate && c.price && c.price > 0 && c.area && c.area > 0 && c.ppsf &&
    (c.lat == null || miles([lat, lng], [c.lat, c.lng]) == null || miles([lat, lng], [c.lat, c.lng]) <= 10));
  if (!valid.length) return { err: 'no validated sold comps (missing sold dates or none within 10mi)' };
  valid.sort((a, b) => (Math.abs(a.ppsf - ppsf) - Math.abs(b.ppsf - ppsf)) || (Math.abs(a.area - (a.area || 0)) - Math.abs(b.area - (b.area || 0))));
  return { comps: valid.slice(0, 5) };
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
        if (/(comparableSales|compList|similarHomes|recentlySold)/i.test(body)) {
          const j = JSON.parse(body);
          const list = j?.comps || j?.similarHomes || j?.comparableSales || j?.results || [];
          if (Array.isArray(list) && list.length) {
            for (const c of list) {
              const price = c.unformattedPrice ?? c.price ?? null;
              const area = c.area ?? c.livingArea ?? null;
              if (price && area) {
                pageComps.push({
                  street: c.addressStreet ?? c.streetAddress ?? '—',
                  city: c.addressCity ?? c.city,
                  price, beds: c.beds, baths: c.baths, area,
                  ppsf: c.pricePerSquareFoot ?? Math.round(price / area),
                  soldDate: c.soldDate ?? c.dateSoldString ?? c.dateSold ?? null,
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
    const isDenied = () => Promise.race([
      page.evaluate(() => document.title.includes('denied')).catch(() => true),
      sleep(3000).then(() => true),
    ]);
    if (await isDenied()) {
      console.log('Zillow block detected — 🧩 solve the captcha in the Chrome window (waiting up to 5 min)...');
      for (let i = 0; i < 150; i++) {
        await sleep(2000);
        if (!(await isDenied())) { console.log('  captcha cleared — continuing'); break; }
      }
      if (await isDenied()) { console.error('still blocked after 5 min — retry later'); await browser.close(); process.exit(2); }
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
      for (let attempt = 1; attempt <= 4 && sold.err; attempt++) {
        sold = await fetchSoldComps(page, rec.zip, rec.latitude, rec.longitude, rec.pricePerSqft);
        if (sold.err) {
          console.log(`  comps attempt ${attempt}/4: ${sold.err}`);
          if (attempt < 4) await sleep(45000 * attempt); // 45s, 90s, 135s backoff
        }
      }
      rec.comps = sold.comps || [];
      if (sold.err) console.log('  comps note:', sold.err);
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
