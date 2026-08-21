#!/usr/bin/env node
// brief-gen.js — property brief PDF generator (per strategy/apex-brief-generation.md).
//   node brief-gen.js <enriched.json> [--prose prose.json] [--out DIR] [--lead "First Name"]
// Deterministic layout; numbers injected from JSON only. LLM writes ONLY the 4 prose
// blocks (passed via --prose). QA gate runs on every brief; blocks on any failure.
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs');
const path = require('path');
puppeteer.use(StealthPlugin());

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------- QA GATE (from the spec §7) ----------------
function qaGate(rec, prose, html) {
  const errors = [];
  // scrub base64 (photos) — they'd poison every text scan below
  const scrub = (t) => t.replace(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g, '');
  const htmlText = scrub(html);
  const jsonText = scrub(JSON.stringify(rec));
  const fullUrl = rec.url && rec.url.startsWith('http') ? rec.url : 'https://www.zillow.com' + (rec.url || '');
  // 1. range sanity
  if (rec.beds != null && (rec.beds < 1 || rec.beds > 12)) errors.push(`beds out of range: ${rec.beds}`);
  if (rec.baths != null && (rec.baths < 1 || rec.baths > 10)) errors.push(`baths out of range: ${rec.baths}`);
  if (rec.yearBuilt != null && (rec.yearBuilt < 1800 || rec.yearBuilt > new Date().getFullYear())) errors.push(`yearBuilt out of range: ${rec.yearBuilt}`);
  if (rec.sqft != null && (rec.sqft < 500 || rec.sqft > 20000)) errors.push(`sqft out of range: ${rec.sqft}`);
  if (rec.price != null && (rec.price < 10000 || rec.price > 5000000)) errors.push(`price out of range: ${rec.price}`);
  // 2. number cross-check: every numeral in LLM prose must exist in the JSON
  const proseAll = Object.values(prose || {}).join(' ');
  const numerals = proseAll.match(/\d[\d,]*/g) || [];
  for (const n of numerals) {
    const clean = n.replace(/,/g, '');
    if (!jsonText.includes(clean) && !jsonText.includes(n)) errors.push(`prose numeral ${n} not in JSON`);
  }
  // 3. spacing scan (on rendered text — strip tags/attributes so CSS doesn't false-positive)
  const textOnly = htmlText.replace(/<[^>]*>/g, ' ').replace(/\s{2,}/g, ' ');
  const artifacts = textOnly.match(/[a-z][A-Z]{2,}/g) || [];
  const badWords = (textOnly.match(/\S{26,}/g) || []).filter(w => !w.includes('—') && !w.includes('/') && !w.includes('.'));
  if (artifacts.length) errors.push(`spacing artifacts: ${artifacts.slice(0, 5)}`);
  if (badWords.length) errors.push(`overlong words: ${badWords.slice(0, 3)}`);
  if (/\$\d+\$/.test(htmlText)) errors.push('doubled currency');
  // 4. encoding
  if (/[\uFFFD]/.test(htmlText)) errors.push('replacement chars in output');
  if (/Confidential\s+\d/.test(htmlText)) errors.push('stray digit after Confidential');
  // 5. link check
  if (!fullUrl || !/zillow\.com/.test(fullUrl)) errors.push('missing Zillow link');
  // 6. completeness
  for (const k of ['price', 'beds', 'baths', 'sqft', 'zestimate', 'street', 'city', 'state', 'zip']) {
    if (rec[k] == null) errors.push(`missing required field: ${k}`);
  }
  if (/None|null|undefined/i.test(htmlText)) errors.push('null/None leaked into output');
  return errors;
}

// ---------------- HTML TEMPLATE (deterministic; numbers from JSON) ----------------
function buildHtml(rec, prose, lead) {
  const fmt = (n) => n == null ? '—' : '$' + n.toLocaleString('en-US');
  const ppsf = rec.pricePerSqft ?? (rec.price && rec.sqft ? Math.round(rec.price / rec.sqft) : null);
  const arvLow = Math.round(rec.zestimate * 0.9), arvHigh = Math.round(rec.zestimate * 1.1);
  const rehab = Math.max(5000, Math.round((rec.sqft * 12) / 500) * 500);
  const dom = rec.daysOnZillow ?? '—';
  const comps = (rec.comps || []).slice(0, 5);
  const maxPpsf = Math.max(ppsf || 0, ...comps.map(c => c.ppsf || 0), 1);

  // comps bar chart (inline SVG, generated in code)
  const barW = 460, barH = 200, pad = 30;
  const rows = [{ label: 'SUBJECT', v: ppsf || 0, sub: rec.street }, ...comps.map(c => ({ label: (c.street || '?').split(' ')[0], v: c.ppsf || 0, sub: c.street || '' }))];
  const chart = `<svg viewBox="0 0 ${barW} ${barH}" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto">
    ${rows.map((r, i) => {
      const x = pad + i * ((barW - pad * 2) / rows.length);
      const h = Math.max(2, (r.v / maxPpsf) * (barH - 60));
      const y = barH - 30 - h;
      return `<g><rect x="${x + 8}" y="${y}" width="${(barW - pad * 2) / rows.length - 16}" height="${h}" fill="${i === 0 ? '#1a2b4a' : '#3e6b9e'}" rx="3"/>
        <text x="${x + (barW - pad * 2) / rows.length / 2}" y="${y - 6}" text-anchor="middle" font-size="11" fill="#222">${r.v ? '$' + r.v : '—'}</text>
        <text x="${x + (barW - pad * 2) / rows.length / 2}" y="${barH - 8}" text-anchor="middle" font-size="9" fill="#555">${r.label}</text></g>`;
    }).join('')}
  </svg>`;

  const photo = (src) => src ? `<img src="${src}" style="width:100%;height:auto;border-radius:4px"/>` : '';
  const hero = rec.photos?.[0] ? photo(rec.photos[0]) : '';
  const grid = (rec.photos || []).slice(1, 5).map(p => `<div style="flex:1;min-width:40%">${photo(p)}</div>`).join('');

  const compRows = comps.map(c => `<tr><td>${c.street || '—'}</td><td>${fmt(c.price)}</td><td>${c.area ?? '—'}</td><td>${c.ppsf ? '$' + c.ppsf : '—'}</td><td>${c.soldDate ?? 'recent'}</td></tr>`).join('');
  const compsSection = comps.length
    ? `<h2>Comparable Sales</h2>${chart}<table><tr><th>Address</th><th>Sold</th><th>Sqft</th><th>$/sqft</th><th>Sold</th></tr>${compRows}</table>
       <p style="font-size:12px;color:#333"><strong>Takeaway:</strong> comps cluster at $${Math.min(...comps.map(c => c.ppsf || 0))}–$${Math.max(...comps.map(c => c.ppsf || 0))}/sqft vs subject at $${ppsf}/sqft as-is.</p>`
    : `<h2>Comparable Sales</h2><p>Comps unavailable for this property — figures omitted rather than estimated.</p>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    @page { size: Letter; margin: 14mm 14mm 16mm 14mm; }
    body { font-family: Arial, Helvetica, sans-serif; color: #1c1c1c; font-size: 12px; line-height: 1.5; }
    .page { page-break-after: always; }
    .page:last-child { page-break-after: auto; }
    h1 { font-size: 22px; color: #1a2b4a; margin: 0 0 4px 0; }
    h2 { font-size: 15px; color: #1a2b4a; border-bottom: 2px solid #1a2b4a; padding-bottom: 3px; margin: 18px 0 10px 0; }
    table { width: 100%; border-collapse: collapse; margin: 8px 0; }
    th, td { border: 1px solid #ccc; padding: 5px 7px; text-align: left; font-size: 11px; }
    th { background: #f0f3f8; color: #1a2b4a; }
    .muted { color: #666; }
    .brand { letter-spacing: 3px; font-size: 13px; color: #1a2b4a; font-weight: bold; }
    .tag { display: inline-block; background: #1a2b4a; color: #fff; padding: 2px 10px; border-radius: 3px; font-size: 10px; }
    .cards { display: flex; gap: 10px; }
    .card { flex: 1; border: 1px solid #ccc; border-radius: 5px; padding: 8px; font-size: 11px; }
    .card h3 { margin: 0 0 5px 0; font-size: 12px; color: #1a2b4a; }
    .cols { display: flex; gap: 14px; }
    .col { flex: 1; }
    .big { font-size: 26px; color: #1a2b4a; font-weight: bold; }
    .disc { border: 1px solid #ddd; background: #fafafa; padding: 8px; font-size: 10px; color: #555; margin-top: 16px; }
    a { color: #1a2b4a; }
  </style></head><body>

  <div class="page">
    <div class="brand">APEX REALTY SCOUTS</div>
    <h1>Property Intelligence Brief</h1>
    <div class="muted">${rec.street}, ${rec.city}, ${rec.state} ${rec.zip} · Generated ${new Date().toISOString().slice(0, 10)} · Prepared for ${lead} — Confidential</div>
    ${hero}
  </div>

  <div class="page">
    <h2>Property Overview</h2>
    <div class="cols">
      <div class="col"><table>
        <tr><th>Property Profile</th><th></th></tr>
        <tr><td>Address</td><td>${rec.street}, ${rec.city} ${rec.zip}</td></tr>
        <tr><td>Type</td><td>${rec.homeType ?? '—'}</td></tr>
        <tr><td>Year Built</td><td>${rec.yearBuilt ?? '—'}</td></tr>
        <tr><td>Lot Size</td><td>${rec.lotSize ? rec.lotSize.toLocaleString() + ' sqft' : '—'}</td></tr>
        <tr><td>Parking</td><td>${rec.parking?.features?.join(', ') || (rec.parking?.hasGarage ? 'Garage' : '—')}</td></tr>
        <tr><td>HOA</td><td>${rec.monthlyHoaFee != null ? '$' + rec.monthlyHoaFee + '/mo' : 'No HOA'}</td></tr>
        <tr><td>MLS</td><td>${rec.mlsId ?? '—'}</td></tr>
      </table></div>
      <div class="col"><table>
        <tr><th>Interior</th><th></th></tr>
        <tr><td>Bedrooms</td><td>${rec.beds ?? '—'}</td></tr>
        <tr><td>Bathrooms</td><td>${rec.baths ?? '—'}</td></tr>
        <tr><td>Living Area</td><td>${rec.sqft ? rec.sqft.toLocaleString() + ' sqft' : '—'}</td></tr>
        <tr><td>Price / Sqft</td><td>${ppsf ? '$' + ppsf : '—'}</td></tr>
        <tr><td>Status</td><td>${rec.homeStatus ?? '—'}</td></tr>
        <tr><td>Days on Zillow</td><td>${dom}</td></tr>
      </table></div>
    </div>
    <h2>Condition Summary</h2>
    <p>${prose?.condition || '—'}</p>
    <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px">${grid}</div>
  </div>

  <div class="page">
    <h2>Pricing &amp; Market Position</h2>
    <table>
      <tr><th>List Price</th><td class="big">${fmt(rec.price)}</td></tr>
      <tr><td>Prior Price</td><td>${rec.priorPrice ? fmt(rec.priorPrice) + (rec.priorPriceDate ? ' (' + rec.priorPriceDate + ')' : '') : 'No reduction'}</td></tr>
      <tr><td>$/Sqft</td><td>${ppsf ? '$' + ppsf : '—'}</td></tr>
      <tr><td>Tax Assessed Value / Rate</td><td>${rec.propertyTaxRatePct ? rec.propertyTaxRatePct + '%' : '—'}</td></tr>
      <tr><td>Annual Taxes (est.)</td><td>${rec.annualTaxEstimate ? fmt(rec.annualTaxEstimate) : '—'}</td></tr>
      <tr><td>Days on Market</td><td>${dom}</td></tr>
      <tr><td>Zillow Listing</td><td><a href="https://www.zillow.com${rec.url}">zillow.com${rec.url}</a></td></tr>
    </table>
    <h2>Market Context</h2>
    <p>${prose?.market || '—'}</p>
    <div class="muted" style="font-size:11px">Zestimate ${fmt(rec.zestimate)} · Rent estimate ${fmt(rec.rentZestimate)}/mo · ${rec.pageViewCount ?? '—'} views · ${rec.favoriteCount ?? '—'} saves</div>
  </div>

  <div class="page">
    ${compsSection}
  </div>

  <div class="page">
    <h2>Value Gap &amp; Investment Scenarios</h2>
    <div class="cols">
      <div class="col"><h3>Why it trades at a discount</h3>${prose?.discountWhy || '—'}</div>
      <div class="col"><h3>Why that is opportunity</h3>${prose?.discountOpp || '—'}</div>
    </div>
    <div class="cards">
      <div class="card"><h3>Fix &amp; Flip</h3>ARV ${fmt(arvLow)}–${fmt(arvHigh)} (Zestimate ±10%)<br/>Rehab est. ${fmt(rehab)} (model heuristic)<br/>Gross spread ${fmt(Math.max(0, rec.zestimate - rec.price - rehab))}</div>
      <div class="card"><h3>Rental</h3>Rent est. ${fmt(rec.rentZestimate)}/mo<br/>Annual tax est. ${fmt(rec.annualTaxEstimate)}<br/>Yield ≈ ${rec.rentZestimate ? (rec.rentZestimate * 12 / rec.price * 100).toFixed(1) + '%' : '—'} (gross)</div>
      <div class="card"><h3>Buy &amp; Hold</h3>Discount to Zestimate ${rec.zestimate ? Math.round((1 - rec.price / rec.zestimate) * 100) + '%' : '—'}<br/>Equity cushion ${rec.zestimate ? fmt(rec.zestimate - rec.price) : '—'}</div>
    </div>
    <p class="muted" style="font-size:10px">Scenario figures are code-derived model estimates from Zillow data — not appraisals. Full diligence required.</p>
  </div>

  <div class="page">
    <h2>Risk &amp; Opportunity</h2>
    <div class="cols">
      <div class="col"><h3>Strengths</h3>${prose?.strengths || '—'}</div>
      <div class="col"><h3>Risks</h3>${prose?.risks || '—'}</div>
    </div>
    <h2>Verdict</h2>
    <p>${prose?.verdict || '—'}</p>
    <div class="disc">Disclaimer: This brief is informational only, generated from public listing data. It is not investment advice. Independent due diligence, inspection, and title review are required before any offer.</div>
  </div>

  <div class="page">
    <h2>Next Step</h2>
    <p>This brief is one of the opportunities we flagged in ${rec.city} this month. If this analysis is useful, we deliver briefs like this on demand.</p>
    <p><strong>Starter — $199/mo:</strong> weekly decision-ready briefs for ${rec.city}. Self-serve, cancel any month, keep every brief.</p>
    <p><a href="https://apexrealtyscouts.com/checkout/starter">→ apexrealtyscouts.com/checkout/starter</a></p>
    <p class="muted">No call. No pitch. Everything runs over email.</p>
  </div>

  </body></html>`;
}

async function main() {
  const args = process.argv.slice(2);
  let enrichedFile = null, proseFile = null, out = '.', lead = 'there';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--prose') proseFile = args[++i];
    else if (args[i] === '--out') out = args[++i];
    else if (args[i] === '--lead') lead = args[++i];
    else if (!enrichedFile) enrichedFile = args[i];
  }
  if (!enrichedFile) { console.error('usage: node brief-gen.js <enriched.json> [--prose prose.json] [--lead "Name"]'); process.exit(1); }
  const rec = JSON.parse(fs.readFileSync(enrichedFile, 'utf8'));
  const prose = proseFile ? JSON.parse(fs.readFileSync(proseFile, 'utf8')) : {};
  // code-computed derived fields (deterministic; prose may cite them — QA cross-checks them)
  if (rec.zestimate && rec.price) {
    rec.gapToZestimate = rec.zestimate - rec.price;
    rec.discountPct = Math.round((1 - rec.price / rec.zestimate) * 1000) / 10;
  }
  if (rec.sqft) rec.rehabEstimate = Math.max(5000, Math.round((rec.sqft * 12) / 500) * 500);
  if (rec.zestimate) { rec.arvLow = Math.round(rec.zestimate * 0.9); rec.arvHigh = Math.round(rec.zestimate * 1.1); }
  if (rec.gapToZestimate != null && rec.rehabEstimate != null) rec.grossSpread = Math.max(0, rec.gapToZestimate - rec.rehabEstimate);

  // photos → base64 data URIs (local files next to the enriched json or ./enriched_photos)
  const photosDir = path.join(path.dirname(enrichedFile), 'enriched_photos');
  if (fs.existsSync(photosDir)) {
    const files = fs.readdirSync(photosDir).filter(f => /\.jpe?g$/i.test(f)).sort();
    rec.photos = files.map(f => {
      const b = fs.readFileSync(path.join(photosDir, f));
      return 'data:image/jpeg;base64,' + b.toString('base64');
    });
  }

  const html = buildHtml(rec, prose, lead);
  const qaErrors = qaGate(rec, prose, html);
  if (qaErrors.length) {
    console.error('QA GATE FAILED:');
    for (const e of qaErrors) console.error('  ✗', e);
    process.exit(3);
  }
  console.log('QA gate: PASS (' + (Object.values(prose).filter(Boolean).length || 0) + ' prose blocks, ' + (rec.comps || []).length + ' comps)');

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: 'networkidle0' });
  await sleep(500);
  const slug = `${rec.street.replace(/[^a-zA-Z0-9]+/g, '_')}_${rec.city}_${rec.state}`;
  const pdfPath = path.join(out, `Apex_Brief_${slug}.pdf`);
  await page.pdf({ path: pdfPath, format: 'Letter', printBackground: true });
  await browser.close();

  const stat = fs.statSync(pdfPath);
  console.log(`✅ ${pdfPath} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
