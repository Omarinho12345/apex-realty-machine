#!/usr/bin/env node
// scraper-v2.js — Zillow scraper v2: Node-side API calls (session cookies), full coverage,
// rich fields, resume, adaptive range splitting, rate-limit recovery, LIVE STATUS + captcha ALERTS.
//   node scraper-v2.js <city> <state> [--headless] [--teaser] [--out DIR] [--max-pages N]
//
// Live tracking: writes status_<CITY>_<STATE>.json after every page —
//   { records, estimatedTotal, pct, currentRange, currentPage, phase, captchaNeeded, updatedAt }
// Captcha alerts: console + optional Telegram/Discord webhook (env: TELEGRAM_BOT_TOKEN,
//   TELEGRAM_CHAT_ID or DISCORD_WEBHOOK_URL).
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
const MAX_PAGES = 25, RETRIES = 3, SPLIT_AT = 900, MAX_DEPTH = 4, PAGES_BEFORE_COOLDOWN = 8;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function parseArgs(argv) {
  const a = { city: argv[2], state: argv[3], headless: false, teaser: false, out: '.', ranges: null, maxPages: MAX_PAGES };
  for (let i = 4; i < argv.length; i++) {
    if (argv[i] === '--headless') a.headless = true;
    if (argv[i] === '--teaser') a.teaser = true;
    if (argv[i] === '--out') a.out = argv[++i];
    if (argv[i] === '--max-pages') a.maxPages = parseInt(argv[++i], 10);
    if (argv[i] === '--ranges') {
      a.ranges = argv[++i].split(';').map(r => {
        const [mn, mx] = r.split('-').map(v => (v && v !== '*') ? parseInt(v, 10) : null);
        return { min: mn, max: mx };
      });
    }
  }
  return a;
}

// ---------------- live status + alerts ----------------
let STATUS = null, STATUS_FILE = null;
function setStatus(partial) {
  if (!STATUS) return;
  Object.assign(STATUS, partial, { updatedAt: new Date().toISOString() });
  try { fs.writeFileSync(STATUS_FILE, JSON.stringify(STATUS, null, 1)); } catch {}
}

async function alert(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  const webhook = process.env.DISCORD_WEBHOOK_URL;
  if (webhook) fetch(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: msg.slice(0, 1900) }) }).catch(() => {});
  const t = process.env.TELEGRAM_BOT_TOKEN, c = process.env.TELEGRAM_CHAT_ID;
  if (t && c) fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: c, text: msg }) }).catch(() => {});
}

async function launch(opts) {
  return puppeteer.launch({
    headless: opts.headless,
    defaultViewport: null,
    userDataDir: path.join(__dirname, 'user_data'),
    args: ['--start-maximized', '--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-setuid-sandbox'],
  });
}

// Waits while a captcha/block is present; alerts the human on state changes.
async function waitCaptcha(page) {
  let wasBlocked = false;
  for (let i = 0; i < 150; i++) {
    const has = await page.$('#px-captcha-wrapper, .px-captcha-container').catch(() => null);
    const denied = await page.evaluate(() => document.title.includes('denied')).catch(() => false);
    const blocked = !!(has || denied);
    if (blocked && !wasBlocked) {
      wasBlocked = true;
      setStatus({ captchaNeeded: true, phase: 'CAPTCHA — solve in browser window' });
      await alert('🧩 CAPTCHA/block on Zillow — please solve it in the Chrome window');
    }
    if (!blocked && wasBlocked) {
      wasBlocked = false;
      setStatus({ captchaNeeded: false });
      await alert('✅ Captcha cleared — continuing');
    }
    if (!blocked) return true;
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
        if (!ok) { console.log('  still blocked — cooling down 60s and retrying'); await sleep(60000); continue; }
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
            if (!regionSelection && rs?.regionInfo) regionSelection = rs.regionInfo.map(r => ({ regionId: r.regionId, regionType: r.regionType }));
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

async function getCookies(page) {
  try {
    const cookies = await page.cookies('https://www.zillow.com');
    return cookies.map(c => `${c.name}=${c.value}`).join('; ');
  } catch { return ''; }
}

// Node-side API call — no page context involved (immune to detached-frame issues).
async function apiFetch(cookieHeader, region, bounds, range, pn) {
  const sqs = {
    pagination: { currentPage: pn },
    isMapVisible: true,
    mapBounds: bounds,
    regionSelection: region,
    filterState: {
      sortSelection: { value: 'days' },
      price: { min: range.min, ...(range.max != null ? { max: range.max } : {}) },
      isAllHomes: { value: true },
    },
    isListVisible: true,
  };
  const res = await fetch('https://www.zillow.com/async-create-search-page-state', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': cookieHeader,
      'User-Agent': UA,
      'Referer': 'https://www.zillow.com/homes/',
    },
    body: JSON.stringify({ searchQueryState: sqs, wants: { cat1: ['listResults'] }, requestId: Date.now() % 100000, isDebugRequest: false }),
  });
  if (!res.ok) throw new Error('API HTTP ' + res.status);
  return res.json();
}

function cleanRecord(r) {
  const h = r.hdpData?.homeInfo || {};
  const price = r.unformattedPrice ?? r.price ?? null;
  const area = r.area ?? h.livingArea ?? null;
  return {
    zpid: r.zpid ?? null,
    url: r.detailUrl ?? null,
    address: r.address ?? null,
    street: r.addressStreet ?? null,
    city: r.addressCity ?? null,
    state: r.addressState ?? null,
    zip: r.addressZipcode ?? null,
    price, priceLabel: r.price ?? null,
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
  return (sr.listResults && sr.listResults.length) ? sr.listResults : (sr.relaxedResults || []);
}
function totalCount(j) {
  const sr = j?.cat1?.searchResults || {};
  return sr.totalResultCount ?? j?.cat1?.searchList?.totalResultCount ?? null;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (!opts.city || !opts.state) { console.error('usage: node scraper-v2.js <city> <state> [--headless] [--teaser] [--out DIR]'); process.exit(1); }
  const city = opts.city.trim(), state = opts.state.trim().toUpperCase();
  const slug = `${city.replace(/ /g, '-')}_${state}`;
  const ranges = opts.ranges || DEFAULT_RANGES;
  const all = new Map();

  STATUS = { city, state, records: 0, estimatedTotal: null, pct: null, currentRange: '', currentPage: 0, phase: 'starting', captchaNeeded: false, startedAt: new Date().toISOString() };
  STATUS_FILE = path.join(opts.out, `status_${slug}.json`);

  // Single-instance lock: refuse to start if another scraper is already running for this city
  // (two instances writing the same properties file corrupt/regress each other's data).
  const LOCK = path.join(opts.out, `.lock_${slug}`);
  if (fs.existsSync(LOCK)) {
    const pid = parseInt(fs.readFileSync(LOCK, 'utf8'), 10);
    try { process.kill(pid, 0); console.error(`FATAL: another scraper instance running (pid ${pid}) — exiting to protect data`); process.exit(1); }
    catch { fs.unlinkSync(LOCK); }
  }
  fs.writeFileSync(LOCK, String(process.pid));
  process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch {} });

  const prevFile = path.join(opts.out, `properties_${slug}.json`);
  if (fs.existsSync(prevFile)) {
    try { for (const r of JSON.parse(fs.readFileSync(prevFile, 'utf8'))) if (r.zpid) all.set(String(r.zpid), r); } catch {}
  }
  console.log(`\n=== Zillow v2 scrape: ${city}, ${state} === resumed with ${all.size} records`);
  setStatus({ records: all.size, phase: 'resumed' });
  const started = Date.now();

  const browser = await launch(opts);
  const page = await browser.newPage();
  setStatus({ phase: 'loading search state' });

  const st = await getSearchState(page, city, state);
  if (!st) { console.error('FATAL: could not get region selection for', city); await browser.close(); process.exit(1); }
  console.log('region:', JSON.stringify(st.regionSelection));
  let cookieHeader = await getCookies(page);

  const saveAll = () => {
    const arr = Array.from(all.values());
    fs.writeFileSync(path.join(opts.out, `properties_${slug}.json`), JSON.stringify(arr, null, 1));
    setStatus({ records: arr.length });
    return arr;
  };

  const seenTotals = new Map();   // range key -> site total (for the live % estimate)
  const queue = ranges.map(r => ({ ...r, depth: 0 }));
  let cookieRefreshes = 0;

  while (queue.length) {
    const range = queue.shift();
    const key = `${range.min}-${range.max ?? 'any'}`;
    console.log(`\n--- range: $${range.min ?? 0} - ${range.max != null ? '$' + range.max : 'Any'} (depth ${range.depth}) ---`);
    setStatus({ currentRange: key, currentPage: 0, phase: 'scraping' });
    let emptyPages = 0, rangeNew = 0, zeroNewStreak = 0, pagesSinceCooldown = 0;

    for (let pn = 1; pn <= opts.maxPages; pn++) {
      if (pagesSinceCooldown >= PAGES_BEFORE_COOLDOWN) {
        console.log('  pacing — 45s cooldown after 8 pages');
        await sleep(45000);
        pagesSinceCooldown = 0;
      }
      let j = null, lastErr = '';
      const tryFetch = async () => {
        try { return await apiFetch(cookieHeader, st.regionSelection, st.mapBounds, range, pn); }
        catch (e) { lastErr = e.message; return null; }
      };
      for (let attempt = 1; attempt <= RETRIES && !j; attempt++) {
        j = await tryFetch();
        if (!j) {
          if (attempt === RETRIES) console.log(`  page ${pn} failed after ${RETRIES}: ${lastErr}`);
          else { console.log(`  page ${pn} attempt ${attempt} failed (${lastErr}) — retrying`); await sleep(5000 * attempt); }
        }
      }
      // Rate-limit / session recovery: surface the page (human sees captcha), cooldown, refresh cookies.
      if (!j && /403|detached|frame|network/i.test(lastErr)) {
        setStatus({ phase: 'rate-limited — cooldown', captchaNeeded: true });
        await alert(`⚠️ Zillow rate-limited (${lastErr.slice(0, 60)}) — 120s cooldown. Solve captcha if it appears.`);
        await page.goto(`https://www.zillow.com/homes/${city.replace(/ /g, '-')}-${state}_rb/`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await waitCaptcha(page);
        await sleep(120000);
        cookieHeader = await getCookies(page); cookieRefreshes++;
        setStatus({ captchaNeeded: false, phase: 'scraping' });
        for (let attempt = 1; attempt <= 3 && !j; attempt++) {
          j = await tryFetch();
          if (!j) { console.log(`  post-cooldown attempt ${attempt} failed: ${lastErr}`); await sleep(20000); }
        }
      }
      if (j) pagesSinceCooldown++;
      if (!j) break;

      const list = pickList(j);
      const total = totalCount(j);
      if (total != null) seenTotals.set(key, total);
      if (!list.length) { emptyPages++; if (emptyPages >= 2) break; continue; }
      emptyPages = 0;

      let newOnPage = 0;
      for (const raw of list) {
        const rec = cleanRecord(raw);
        if (!rec.zpid) continue;
        if (!all.has(String(rec.zpid))) { all.set(String(rec.zpid), rec); newOnPage++; rangeNew++; zeroNewStreak = 0; }
        else all.set(String(rec.zpid), rec);
      }
      if (newOnPage === 0) zeroNewStreak++; else zeroNewStreak = 0;

      console.log(`  page ${pn}: ${list.length} results (+${newOnPage} new) | site total: ${total ?? '?'} | collected: ${all.size}`);
      saveAll();
      setStatus({ currentPage: pn, estimatedTotal: [...seenTotals.values()].reduce((a, b) => a + b, null) || null });
      const est = STATUS.estimatedTotal;
      if (est) setStatus({ pct: Math.min(100, Math.round(1000 * all.size / est) / 10) });
      await sleep(800 + Math.random() * 1200);

      if (total != null && total > SPLIT_AT && range.depth < MAX_DEPTH && pn === 1) {
        // For open-ended ranges (max null) use an expanding cap (3x min, at least $2M)
        // so splits never produce inverted bands (min > max).
        const upper = range.max ?? Math.max(Math.ceil((range.min ?? 0) * 3), 2000000);
        const mid = Math.floor((upper + (range.min ?? 0)) / 2);
        if (mid > (range.min ?? 0)) {
          queue.unshift({ min: range.min, max: mid, depth: range.depth + 1 }, { min: mid, max: range.max, depth: range.depth + 1 });
          console.log(`  SPLIT → $${range.min}–${mid} and $${mid}–${range.max}`);
          break;
        }
      }
      if (total != null && rangeNew >= total) { console.log('  reached range total'); break; }
      if (total != null && pn >= Math.ceil(total / 40) + 2) break;
      if (total == null && pn >= 10) break;
      if (zeroNewStreak >= 2) { console.log('  two empty pages — stopping'); break; }
    }
    saveAll();
  }

  const arr = saveAll();
  const elapsed = ((Date.now() - started) / 1000).toFixed(0);
  console.log(`\n=== DONE: ${arr.length} properties in ${elapsed}s ===`);
  setStatus({ phase: 'done', estimatedTotal: arr.length, pct: 100, records: arr.length });

  const priced = arr.filter(r => r.price && r.price > 0);
  const med = (xs) => { if (!xs.length) return null; xs.sort((a, b) => a - b); return xs[Math.floor(xs.length / 2)]; };
  const stats = {
    city, state, scrapedAt: new Date().toISOString(), count: arr.length,
    medianPrice: med(priced.map(r => r.price)),
    medianPricePerSqft: med(priced.filter(r => r.pricePerSqft).map(r => r.pricePerSqft)),
    withZestimate: priced.filter(r => r.zestimate).length,
    withSqft: priced.filter(r => r.sqft).length,
    newConstruction: arr.filter(r => r.isNewConstruction).length,
  };
  fs.writeFileSync(path.join(opts.out, `summary_${slug}.json`), JSON.stringify(stats, null, 1));
  console.log('stats:', JSON.stringify(stats));

  if (opts.teaser) {
    const deals = priced
      .filter(r => r.zestimate && r.zestimate > r.price && !['MANUFACTURED', 'LOT', 'MOBILE'].includes((r.homeType || '').toUpperCase()) && r.beds > 0)
      .map(r => ({ ...r, deviationPct: Math.round(((r.zestimate - r.price) / r.zestimate) * 100) }))
      .sort((a, b) => b.deviationPct - a.deviationPct)
      .slice(0, 10);
    if (deals.length) {
      const teaserDir = path.join(__dirname, '..', 'engine', 'teasers');
      fs.mkdirSync(teaserDir, { recursive: true });
      const rehab = Math.max(5000, Math.round((deals[0].sqft * 12) / 500) * 500);
      fs.writeFileSync(path.join(teaserDir, `${city.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`),
        JSON.stringify({
          listPrice: '$' + deals[0].price.toLocaleString(), arv: '$' + deals[0].zestimate.toLocaleString(),
          deviation: deals[0].deviationPct + '%', rehab: '~$' + rehab.toLocaleString() + ' cosmetic (heuristic)',
          source: deals[0].url, address: deals[0].street || deals[0].address, zip: deals[0].zip,
          beds: deals[0].beds, baths: deals[0].baths, sqft: deals[0].sqft, selectedAt: new Date().toISOString(),
        }, null, 1));
      console.log('top flagged:', deals.slice(0, 5).map(d => `${d.street} | $${d.price.toLocaleString()} → $${d.zestimate.toLocaleString()} (${d.deviationPct}%)`));
      console.log('teaser written to engine/teasers/');
    }
  }
  await browser.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
