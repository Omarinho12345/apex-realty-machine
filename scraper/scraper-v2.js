#!/usr/bin/env node
// scraper-v2.js — Zillow scraper v2: JSON API-driven, full coverage, rich fields, resume, stats.
// Uses the same session as the site (cookies in-page) via PUT /async-create-search-page-state.
//   node scraper-v2.js <city> <state> [--ranges a,b,c] [--max-pages N] [--out DIR] [--teaser] [--headless]
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const AnonymizeUAPlugin = require('puppeteer-extra-plugin-anonymize-ua');
const fs = require('fs');
const path = require('path');

puppeteer.use(StealthPlugin());
puppeteer.use(AnonymizeUAPlugin());

const DEFAULT_RANGES = [
  { min: 0, max: 100000 }, { min: 100000, max: 200000 }, { min: 200000, max: 300000 },
  { min: 300000, max: 400000 }, { min: 400000, max: 500000 }, { min: 500000, max: 600000 },
  { min: 600000, max: 800000 }, { min: 800000, max: 1000000 }, { min: 1000000, max: null },
];
const MAX_PAGES = 25;          // Zillow caps ~20-25 pages per query — ranges cover the rest
const RETRIES = 3;

function parseArgs(argv) {
  const args = { city: argv[2], state: argv[3], headless: false, teaser: false, out: '.', ranges: null, maxPages: MAX_PAGES };
  for (let i = 4; i < argv.length; i++) {
    if (argv[i] === '--headless') args.headless = true;
    if (argv[i] === '--teaser') args.teaser = true;
    if (argv[i] === '--out') args.out = argv[++i];
    if (argv[i] === '--max-pages') args.maxPages = parseInt(argv[++i], 10);
    if (argv[i] === '--ranges') {
      args.ranges = argv[++i].split(';').map(r => {
        const [min, max] = r.split('-').map(v => (v && v !== '*') ? parseInt(v, 10) : null);
        return { min, max };
      });
    }
  }
  return args;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function launch(opts) {
  const userDataDir = path.join(__dirname, 'user_data');
  return puppeteer.launch({
    headless: opts.headless,
    defaultViewport: null,
    userDataDir,
    args: ['--start-maximized', '--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-setuid-sandbox'],
  });
}

async function waitCaptcha(page, cb) {
  for (let i = 0; i < 150; i++) {
    const has = await page.$('#px-captcha-wrapper, .px-captcha-container').catch(() => null);
    const denied = await page.evaluate(() => document.title.includes('denied')).catch(() => false);
    if (!has && !denied) return true;
    if (cb) cb(denied ? 'ZILLOW BLOCKED — solve the captcha in the browser window (or wait for cooldown)...' : 'CAPTCHA — solve it in the browser window...');
    await sleep(2000);
  }
  return false;
}

async function getSearchState(page, city, state) {
  const slug = city.replace(/ /g, '-');
  const urls = [
    `https://www.zillow.com/homes/${slug}-${state}_rb/`,
    `https://www.zillow.com/${slug}-${state.toLowerCase()}/`,
  ];
  for (let attempt = 1; attempt <= 3; attempt++) {
    for (const url of urls) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        const ok = await waitCaptcha(page);
        if (!ok) { console.log('  still blocked after wait — cooling down 30s and retrying'); await sleep(30000); continue; }
        await sleep(2500);
      const st = await page.evaluate(() => {
        const el = document.getElementById('__NEXT_DATA__');
        if (!el) return null;
        try {
          const j = JSON.parse(el.textContent);
          const sps = j?.props?.pageProps?.searchPageState;
          const sqs = sps?.queryState || sps?.searchQueryState || j?.props?.pageProps?.searchQueryState;
          const rs = sps?.regionState;
          if (!sqs && !rs) return null;
          let regionSelection = sqs?.regionSelection || null;
          if (!regionSelection && rs?.regionInfo) {
            regionSelection = rs.regionInfo.map(r => ({ regionId: r.regionId, regionType: r.regionType }));
          }
          const mapBounds = sqs?.mapBounds || rs?.regionBounds || null;
          if (!regionSelection) return null;
          return { regionSelection, mapBounds };
        } catch { return null; }
      });
      if (st && st.regionSelection) return st;
    } catch { /* try next url */ }
    }
  }
  return null;
}

// One API page fetch, executed inside the page context (session cookies ride along).
async function fetchPage(page, baseState, regionSelection, mapBounds, range, pageNum) {
  return page.evaluate(async (state, region, bounds, r, pn) => {
    const sqs = {
      pagination: { currentPage: pn },
      isMapVisible: true,
      mapBounds: bounds,
      regionSelection: region,
      filterState: {
        sortSelection: { value: 'days' },
        price: { min: r.min },
        ...(r.max != null ? { price: { min: r.min, max: r.max } } : {}),
        isAllHomes: { value: true },
      },
      isListVisible: true,
    };
    const res = await fetch('/async-create-search-page-state', {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        searchQueryState: sqs,
        wants: { cat1: ['listResults'] },
        requestId: Date.now() % 10000,
        isDebugRequest: false,
      }),
    });
    if (!res.ok) throw new Error('API HTTP ' + res.status);
    return await res.json();
  }, baseState, regionSelection, mapBounds, range, pageNum);
}

function cleanRecord(r) {
  const h = r.hdpData?.homeInfo || {};
  const price = r.unformattedPrice ?? r.price ?? null;
  const area = r.area ?? h.livingArea ?? null;
  return {
    zpid: r.zpid ?? null,
    url: r.detailUrl ?? (r.zpid ? `https://www.zillow.com/homedetails/${r.addressStreet?.replace(/\s+/g, '-') ?? ''}-${r.addressZipcode ?? ''}/${r.zpid}_zpid/` : null),
    address: r.address ?? null,
    street: r.addressStreet ?? null,
    city: r.addressCity ?? null,
    state: r.addressState ?? null,
    zip: r.addressZipcode ?? null,
    price,                       // numeric
    priceLabel: r.price ?? null,
    beds: r.beds ?? h.bedrooms ?? null,
    baths: r.baths ?? h.bathrooms ?? null,
    sqft: area,
    pricePerSqft: price && area ? Math.round(price / area) : null,
    homeType: h.homeType ?? r.contentType ?? null,
    statusText: r.statusText ?? h.homeStatus ?? null,
    daysOnZillow: h.daysOnZillow ?? null,
    lotAreaValue: h.lotAreaValue ?? null,
    lotAreaUnit: h.lotAreaUnit ?? null,
    taxAssessedValue: h.taxAssessedValue ?? null,
    zestimate: h.zestimate ?? r.zestimate ?? null,
    latitude: r.latLong?.latitude ?? null,
    longitude: r.latLong?.longitude ?? null,
    isNewConstruction: !!(h.listing_sub_type?.is_newHome || r.isPaidBuilderNewConstruction),
    isZillowOwned: r.isZillowOwned ?? false,
    imgSrc: r.imgSrc ?? null,
  };
}

function pickList(j) {
  const sr = j?.cat1?.searchResults || {};
  return sr.listResults && sr.listResults.length ? sr.listResults : (sr.relaxedResults || []);
}

function totalCount(j) {
  const sr = j?.cat1?.searchResults || {};
  return sr.totalResultCount ?? j?.cat1?.searchList?.totalResultCount ?? null;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (!opts.city || !opts.state) {
    console.error('usage: node scraper-v2.js <city> <state> [--headless] [--teaser] [--out DIR] [--max-pages N]');
    process.exit(1);
  }
  const city = opts.city.trim();
  const state = opts.state.trim().toUpperCase();
  const slug = `${city.replace(/ /g, '-')}_${state}`;
  const ranges = opts.ranges || DEFAULT_RANGES;
  const all = new Map();       // zpid -> record
  const progress = { city, state, rangesDone: [], pages: {} };
  const progFile = path.join(opts.out, `.progress_${slug}.json`);

  if (fs.existsSync(progFile)) {
    try { Object.assign(progress, JSON.parse(fs.readFileSync(progFile, 'utf8'))); } catch {}
  }

  console.log(`\n=== Zillow v2 scrape: ${city}, ${state} ===`);
  const started = Date.now();
  const browser = await launch(opts);
  const page = await browser.newPage();

  // resume: load previously collected
  const prevFile = path.join(opts.out, `properties_${slug}.json`);
  if (fs.existsSync(prevFile)) {
    try {
      for (const r of JSON.parse(fs.readFileSync(prevFile, 'utf8'))) if (r.zpid) all.set(String(r.zpid), r);
    } catch {}
  }
  console.log(`resumed with ${all.size} existing records`);

  const st = await getSearchState(page, city, state);
  if (!st) { console.error('FATAL: could not get region selection for', city); await browser.close(); process.exit(1); }
  console.log(`region: ${JSON.stringify(st.regionSelection)}`);

  const saveAll = () => {
    const arr = Array.from(all.values());
    fs.writeFileSync(path.join(opts.out, `properties_${slug}.json`), JSON.stringify(arr, null, 1));
    fs.writeFileSync(progFile, JSON.stringify(progress, null, 1));
    return arr;
  };

  // Work queue with adaptive splitting: ranges reporting > SPLIT_AT results get
  // halved recursively so the 25-page API cap never truncates a big city.
  const SPLIT_AT = 900, MAX_DEPTH = 4, PAGES_BEFORE_COOLDOWN = 8;
  const queue = ranges.map(r => ({ ...r, depth: 0 }));

  while (queue.length) {
    const range = queue.shift();
    console.log(`\n--- range: $${range.min ?? 0} - ${range.max != null ? '$' + range.max : 'Any'} (depth ${range.depth}) ---`);
    let emptyPages = 0, rangeNew = 0, zeroNewStreak = 0, pagesSinceCooldown = 0;

    for (let pn = 1; pn <= opts.maxPages; pn++) {
      // Pace the API: after N pages, rest so Zillow's limiter doesn't trip (403).
      if (pagesSinceCooldown >= PAGES_BEFORE_COOLDOWN) {
        console.log(`  pacing — 45s cooldown after ${PAGES_BEFORE_COOLDOWN} pages`);
        await sleep(45000);
        pagesSinceCooldown = 0;
      }
      let j = null;
      let lastErr = '';
      const tryFetch = async () => {
        try { return await fetchPage(page, null, st.regionSelection, st.mapBounds, range, pn); }
        catch (e) { lastErr = e.message; return null; }
      };
      for (let attempt = 1; attempt <= RETRIES && !j; attempt++) {
        j = await tryFetch();
        if (!j) {
          if (attempt === RETRIES) console.log(`  page ${pn} failed after ${RETRIES}: ${lastErr}`);
          else { console.log(`  page ${pn} attempt ${attempt} failed (${lastErr}) — retrying`); await sleep(5000 * attempt); }
        }
      }
      // Rate-limit recovery: surface the page (captcha visible to the human), long cooldown,
      // then HARD-RESET the page context (fresh goto) so fetch() runs on a stable frame.
      if (!j && /403|detached|frame/i.test(lastErr)) {
        console.log(`  ${lastErr.includes('403') ? 'API 403 — rate limited' : 'page context broken'} — surfacing page + 120s cooldown...`);
        await page.goto(`https://www.zillow.com/homes/${slug}-${state}_rb/`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await waitCaptcha(page);
        await sleep(120000);
        await page.goto(`https://www.zillow.com/homes/${slug}-${state}_rb/`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await sleep(5000);
        for (let attempt = 1; attempt <= 3 && !j; attempt++) {
          j = await tryFetch();
          if (!j) { console.log(`  post-cooldown attempt ${attempt} failed: ${lastErr}`); await sleep(20000); }
        }
      }
      if (j) pagesSinceCooldown++;
      if (!j) break;

      const list = pickList(j);
      if (!list.length) { emptyPages++; if (emptyPages >= 2) break; continue; }
      emptyPages = 0;

      let newOnPage = 0;
      for (const raw of list) {
        const rec = cleanRecord(raw);
        if (!rec.zpid) continue;
        if (!all.has(String(rec.zpid))) { all.set(String(rec.zpid), rec); newOnPage++; rangeNew++; zeroNewStreak = 0; }
        else all.set(String(rec.zpid), rec); // refresh existing with richer data
      }
      if (newOnPage === 0) zeroNewStreak++; else zeroNewStreak = 0;
      const total = totalCount(j);
      console.log(`  page ${pn}: ${list.length} results (+${newOnPage} new) | total on site: ${total ?? '?'} | collected: ${all.size}`);
      saveAll();
      await sleep(800 + Math.random() * 1200);   // polite pacing between API calls

      // Adaptive split: too many results for the page cap → halve and re-queue
      if (total != null && total > SPLIT_AT && range.depth < MAX_DEPTH && pn === 1) {
        const mid = Math.floor(((range.max ?? total * 10) + (range.min ?? 0)) / 2);
        const halves = [
          { min: range.min, max: mid, depth: range.depth + 1 },
          { min: mid, max: range.max, depth: range.depth + 1 },
        ];
        queue.unshift(...halves);
        console.log(`  SPLIT → $${halves[0].min}–${halves[0].max} and $${halves[1].min}–${halves[1].max}`);
        break; // process halves next; current results already saved
      }

      // Stop when this range's own total is covered (new-unique or page math)
      if (total != null && rangeNew >= total) { console.log('  reached range total'); break; }
      if (total != null && pn >= Math.ceil(total / 40) + 2) break;
      if (total == null && pn >= 10) break;   // no count available — safety cap
      if (zeroNewStreak >= 2) { console.log('  two empty pages — stopping'); break; }
    }
    saveAll();
  }

  const arr = saveAll();
  const elapsed = ((Date.now() - started) / 1000).toFixed(0);
  console.log(`\n=== DONE: ${arr.length} properties in ${elapsed}s ===`);

  // ---- stats + teaser candidates ----
  const priced = arr.filter(r => r.price && r.price > 0);
  const med = (xs) => { if (!xs.length) return null; xs.sort((a, b) => a - b); return xs[Math.floor(xs.length / 2)]; };
  const pps = priced.filter(r => r.pricePerSqft).map(r => r.pricePerSqft);
  const stats = {
    city, state, scrapedAt: new Date().toISOString(), count: arr.length,
    medianPrice: med(priced.map(r => r.price)),
    medianPricePerSqft: med(pps),
    avgBeds: priced.length ? +(priced.reduce((a, r) => a + (r.beds || 0), 0) / priced.length).toFixed(1) : null,
    withZestimate: priced.filter(r => r.zestimate).length,
    withSqft: priced.filter(r => r.sqft).length,
    newConstruction: arr.filter(r => r.isNewConstruction).length,
  };
  fs.writeFileSync(path.join(opts.out, `summary_${slug}.json`), JSON.stringify(stats, null, 1));
  console.log('stats:', JSON.stringify(stats));

  if (opts.teaser) {
    const deals = priced
      .filter(r => r.zestimate && r.zestimate > r.price)
      .map(r => ({ ...r, deviationPct: Math.round(((r.zestimate - r.price) / r.zestimate) * 100) }))
      .sort((a, b) => b.deviationPct - a.deviationPct)
      .slice(0, 10);
    const teaserDir = path.join(__dirname, '..', 'engine', 'teasers');
    fs.mkdirSync(teaserDir, { recursive: true });
    fs.writeFileSync(path.join(teaserDir, `${city.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`),
      JSON.stringify({
        listPrice: deals[0] ? '$' + deals[0].price.toLocaleString() : '',
        arv: deals[0] ? '$' + deals[0].zestimate.toLocaleString() : '',
        deviation: deals[0] ? deals[0].deviationPct + '%' : '',
        rehab: 'TBD — cosmetic estimate',
        source: deals[0] ? deals[0].url : '',
      }, null, 1));
    console.log('top flagged deals:', deals.slice(0, 5).map(d => `${d.address} | ${d.price} → ${d.zestimate} (${d.deviationPct}%)`));
    console.log('teaser written to engine/teasers/');
  }

  await browser.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
