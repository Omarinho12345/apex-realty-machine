#!/usr/bin/env node
// brief-gen.js — property brief PDF generator (per strategy/apex-brief-generation.md, Render Rules v2).
//   node brief-gen.js <enriched.json> [--prose prose.json] [--out DIR] [--lead "First Name"]
// Deterministic layout; numbers injected from JSON only. LLM writes ONLY the prose blocks
// (via --prose). QA gate runs on every brief; blocks on any failure.
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs');
const path = require('path');
puppeteer.use(StealthPlugin());

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------- helpers ----------------
const fmt = (n) => n == null ? '—' : '$' + n.toLocaleString('en-US');
function humanize(s) {
  if (!s) return '—';
  return String(s).replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}
const stripHouseNumber = (street) => (street || '').replace(/^\d+\s*/, '');
const hiRes = (u) => (u || '').replace(/-p_d\.jpg$/, '-o_a.jpg'); // upgrade thumbnail → ~1024px

// ---------------- QA GATE (spec §7 + §9.4) ----------------
function qaGate(rec, prose, html, pdfInfo) {
  const errors = [];
  const scrub = (t) => t.replace(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g, '');
  const htmlText = scrub(html);
  const textOnly = htmlText.replace(/<[^>]*>/g, ' ').replace(/\s{2,}/g, ' ');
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
  // 3. spacing scan
  const artifacts = textOnly.match(/[a-z][A-Z]{2,}/g) || [];
  const badWords = (textOnly.match(/\S{26,}/g) || []).filter(w => !w.includes('—') && !w.includes('/') && !w.includes('.'));
  if (artifacts.length) errors.push(`spacing artifacts: ${artifacts.slice(0, 5)}`);
  if (badWords.length) errors.push(`overlong words: ${badWords.slice(0, 3)}`);
  if (/\$\d+\$/.test(textOnly)) errors.push('doubled currency');
  // 4. encoding + enum leakage (spec §9.4: raw underscores block)
  if (/[\uFFFD]/.test(textOnly)) errors.push('replacement chars in output');
  if (/Confidential\s+\d/.test(textOnly)) errors.push('stray digit after Confidential');
  if (/[A-Z]_[A-Z]/.test(textOnly)) errors.push('raw enum (underscore) leaked into output');
  // 5. link check
  if (!fullUrl || !/zillow\.com/.test(fullUrl)) errors.push('missing Zillow link');
  // 6. completeness
  for (const k of ['price', 'beds', 'baths', 'sqft', 'street', 'city', 'state', 'zip']) {
    if (rec[k] == null) errors.push(`missing required field: ${k}`);
  }
  if (rec.zestimate == null && rec.compReference == null) errors.push('missing value reference (zestimate or compReference)');
  if (/None|null|undefined/i.test(textOnly)) errors.push('null/None leaked into output');
  // 6b. comps credibility: every comp MUST be a provable sale (sold date or Zillow's RECENTLY_SOLD flag)
  if (Array.isArray(rec.comps) && rec.comps.length) {
    for (const c of rec.comps) {
      const soldProof = c.soldDate || c.statusType === 'RECENTLY_SOLD' || /sold/i.test(c.statusText || '');
      if (!soldProof) errors.push(`comp not a provable sale (active listing leaked): ${c.street}`);
      if (!c.ppsf || !c.price) errors.push(`comp missing price/ppsf: ${c.street}`);
    }
  }
  // 7. file check (spec §9.1): 4-6 pages, no grossly underfull pages
  if (pdfInfo) {
    if (pdfInfo.pages < 4 || pdfInfo.pages > 6) errors.push(`page count ${pdfInfo.pages} outside 4-6`);
    if (pdfInfo.fillRatio < 0.55) errors.push(`pages underfull (fill ratio ${(pdfInfo.fillRatio * 100).toFixed(0)}%)`);
  }
  return errors;
}

// ---------------- HTML TEMPLATE (deterministic; flowing layout per §9) ----------------
function buildHtml(rec, prose, lead) {
  const ppsf = rec.pricePerSqft ?? (rec.price && rec.sqft ? Math.round(rec.price / rec.sqft) : null);
  // value reference: real Zestimate when available, else the comp-derived reference
  // (set by enrich when Zillow has no Zestimate for the property — labeled honestly).
  const reference = rec.zestimate ?? rec.compReference;
  const refLabel = rec.zestimate ? 'Zestimate reference range' : 'Comps-derived reference range';
  const arvLow = rec.arvLow ?? (reference ? Math.round(reference * 0.9) : null);
  const arvHigh = rec.arvHigh ?? (reference ? Math.round(reference * 1.1) : null);
  const rehab = rec.rehabEstimate ?? (rec.sqft ? Math.max(5000, Math.round((rec.sqft * 12) / 500) * 500) : null);
  const dom = rec.daysOnZillow ?? '—';
  const discountPct = rec.discountPct ?? (reference && rec.price ? Math.round((1 - rec.price / reference) * 1000) / 10 : null);

  const comps = (rec.comps || []).slice(0, 5);
  const compPpsfs = comps.map(c => c.ppsf).filter(Boolean);
  const compSpread = compPpsfs.length ? Math.max(...compPpsfs) - Math.min(...compPpsfs) : 0;
  const tightBand = compPpsfs.length && (compSpread <= 10 || (ppsf && compSpread / ppsf < 0.15));
  const allDates = comps.length && comps.every(c => c.soldDate);
  const maxPpsf = Math.max(ppsf || 0, ...compPpsfs, 1);
  // chart label: house number + street name ("1611 Cloverleaf") so same-street comps disambiguate
  const streetLabel = (s) => {
    const num = String(s || '').split(' ')[0] || '';
    const name = stripHouseNumber(s).split(' ')[0] || '';
    return /^\d+$/.test(num) ? `${num} ${name}` : (name || '?');
  };

  // comps visual: range strip (tight band) or bar chart (wide spread)
  let compsVisual = '';
  if (comps.length && tightBand) {
    const lo = Math.min(...compPpsfs), hi = Math.max(...compPpsfs);
    compsVisual = `<p style="font-size:12pt;background:#f0f3f8;border:1px solid #d4dce8;padding:10px 14px;border-radius:4px">
      <strong>Comps:</strong> $${lo}–$${hi}/sqft · <strong>Subject:</strong> $${ppsf}/sqft as-is</p>`;
  } else if (comps.length) {
    const rows = [{ label: 'Subject', v: ppsf || 0 }, ...comps.map(c => ({ label: streetLabel(c.street), v: c.ppsf || 0 }))];
    const bw = 440, bh = 180, pad = 28;
    compsVisual = `<svg viewBox="0 0 ${bw} ${bh}" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto">
      ${rows.map((r, i) => {
        const x = pad + i * ((bw - pad * 2) / rows.length);
        const h = Math.max(2, (r.v / maxPpsf) * (bh - 52));
        const y = bh - 26 - h;
        return `<g><rect x="${x + 6}" y="${y}" width="${(bw - pad * 2) / rows.length - 12}" height="${h}" fill="${i === 0 ? '#1a2b4a' : '#3e6b9e'}" rx="3"/>
          <text x="${x + (bw - pad * 2) / rows.length / 2}" y="${y - 5}" text-anchor="middle" font-size="11" fill="#222">$${r.v}</text>
          <text x="${x + (bw - pad * 2) / rows.length / 2}" y="${bh - 6}" text-anchor="middle" font-size="9" fill="#555">${r.label}</text></g>`;
      }).join('')}
    </svg>`;
  }

  const compRows = comps.map(c => `<tr><td>${c.street || '—'}</td><td>${fmt(c.price)}</td><td>${c.area ?? '—'}</td><td>$${c.ppsf ?? '—'}</td>${allDates ? `<td>${c.soldDate}</td>` : ''}</tr>`).join('');
  const compLo = compPpsfs.length ? Math.min(...compPpsfs) : null;
  const compHi = compPpsfs.length ? Math.max(...compPpsfs) : null;
  const atFloor = ppsf != null && compLo != null && ppsf <= compLo + 1;
  const takeaway = compPpsfs.length
    ? `<strong>Takeaway:</strong> recent comps range $${compLo}–$${compHi}/sqft; ${atFloor ? `subject enters at the floor ($${ppsf}/sqft as-is)` : `subject at $${ppsf}/sqft as-is`}.`
    : '';
  const compsSection = comps.length
    ? `<h2>Comparable Sales</h2>${compsVisual}
       <table><tr><th>Address</th><th>Sold</th><th>Sqft</th><th>$/sqft</th>${allDates ? '<th>Sale Date</th>' : ''}</tr>${compRows}</table>
       <p style="font-size:11pt;color:#333">${takeaway}</p>`
    : `<h2>Comparable Sales</h2><p>Comps unavailable for this property — figures omitted rather than estimated.</p>`;

  const photo = (u) => u ? `<img src="${u}" style="width:100%;height:auto;border-radius:4px"/>` : '';
  const hero = rec.photos?.[0] ? `<img src="${hiRes(rec.photos[0])}" style="width:100%;height:4.4in;object-fit:cover;object-position:center;border-radius:4px"/>` : '';
  const grid = (rec.photos || []).slice(1, 3).map((p, i) =>
    `<div style="width:48%;${i % 2 === 0 ? 'margin-right:4%' : ''};break-inside:avoid;margin-bottom:8px">${photo(hiRes(p))}</div>`).join('');

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    @page { size: Letter; margin: 13mm 14mm 14mm 14mm; }
    body { font-family: Arial, Helvetica, sans-serif; color: #1c1c1c; font-size: 11pt; line-height: 1.5; }
    h1 { font-size: 20pt; color: #1a2b4a; margin: 0 0 4px 0; }
    h2 { font-size: 14pt; color: #1a2b4a; border-bottom: 2px solid #1a2b4a; padding-bottom: 3px; margin: 16px 0 9px 0; break-after: avoid; }
    table { width: 100%; border-collapse: collapse; margin: 8px 0; break-inside: avoid; }
    th, td { border: 1px solid #ccc; padding: 5px 7px; text-align: left; font-size: 10pt; }
    th { background: #f0f3f8; color: #1a2b4a; }
    .muted { color: #666; }
    .brand { letter-spacing: 3px; font-size: 11pt; color: #1a2b4a; font-weight: bold; }
    .stats { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0 14px 0; }
    .stat { flex: 1; min-width: 30%; background: #f0f3f8; border: 1px solid #d4dce8; border-radius: 4px; padding: 7px 10px; font-size: 10pt; }
    .stat b { display: block; font-size: 13pt; color: #1a2b4a; }
    .cards { display: flex; gap: 10px; }
    .card { flex: 1; border: 1px solid #ccc; border-radius: 5px; padding: 8px 10px; font-size: 10.5pt; break-inside: avoid; }
    .card h3 { margin: 0 0 5px 0; font-size: 11pt; color: #1a2b4a; }
    .cols { display: flex; gap: 14px; }
    .col { flex: 1; }
    .keep { break-inside: avoid; }
    .disc { border: 1px solid #ddd; background: #fafafa; padding: 8px 10px; font-size: 9.5pt; color: #555; margin-top: 14px; break-inside: avoid; }
    a { color: #1a2b4a; }
  </style></head><body>

  <div class="keep">
    <div class="brand">APEX REALTY SCOUTS</div>
    <h1>Property Intelligence Brief</h1>
    <div class="muted">${rec.street}, ${rec.city}, ${rec.state} ${rec.zip} · Generated ${new Date().toISOString().slice(0, 10)} · Prepared for ${lead} — Confidential</div>
    ${hero}
    <div class="stats">
      <div class="stat"><b>${fmt(rec.price)}</b>List price</div>
      <div class="stat"><b>${ppsf ? '$' + ppsf : '—'}</b>$/sqft</div>
      <div class="stat"><b>${rec.beds ?? '—'} bd / ${rec.baths ?? '—'} ba</b>${rec.sqft ? rec.sqft.toLocaleString() + ' sqft' : ''}</div>
      <div class="stat"><b>${dom}</b>Days on market</div>
      <div class="stat"><b>${rec.rentZestimate ? '$' + rec.rentZestimate.toLocaleString() + '/mo' : '—'}</b>Rent estimate</div>
      <div class="stat"><b>${discountPct != null ? discountPct + '%' : '—'}</b>Below ${rec.zestimate ? 'Zestimate' : 'reference'}</div>
    </div>
  </div>

  <h2>Property Overview</h2>
  <div class="cols">
    <div class="col keep"><table>
      <tr><th>Property Profile</th><th></th></tr>
      <tr><td>Address</td><td>${rec.street}, ${rec.city} ${rec.zip}</td></tr>
      <tr><td>Type</td><td>${humanize(rec.homeType)}</td></tr>
      <tr><td>Status</td><td>${humanize(rec.homeStatus)}</td></tr>
      <tr><td>Year Built</td><td>${rec.yearBuilt ?? '—'}</td></tr>
      <tr><td>Lot Size</td><td>${rec.lotSize ? rec.lotSize.toLocaleString() + ' sqft' : '—'}</td></tr>
      <tr><td>Parking</td><td>${rec.parking?.features?.join(', ') || (rec.parking?.hasGarage ? 'Garage' : '—')}</td></tr>
      <tr><td>HOA</td><td>${rec.monthlyHoaFee != null ? '$' + rec.monthlyHoaFee + '/mo' : 'No HOA'}</td></tr>
      <tr><td>MLS</td><td>${rec.mlsId ?? '—'}</td></tr>
    </table></div>
    <div class="col keep"><table>
      <tr><th>Interior</th><th></th></tr>
      <tr><td>Bedrooms</td><td>${rec.beds ?? '—'}</td></tr>
      <tr><td>Bathrooms</td><td>${rec.baths ?? '—'}</td></tr>
      <tr><td>Living Area</td><td>${rec.sqft ? rec.sqft.toLocaleString() + ' sqft' : '—'}</td></tr>
      <tr><td>Price / Sqft</td><td>${ppsf ? '$' + ppsf : '—'}</td></tr>
      <tr><td>Rent Estimate</td><td>${rec.rentZestimate ? '$' + rec.rentZestimate.toLocaleString() + '/mo' : '—'}</td></tr>
      ${rec.annualTax ? '<tr><td>Annual Taxes</td><td>' + fmt(rec.annualTax) + ' (public record)</td></tr>' : ''}
    </table></div>
  </div>
  <div class="keep"><h2>Condition Summary</h2><p>${prose?.condition || '—'}</p></div>
  <div style="display:flex;flex-wrap:wrap;justify-content:space-between;margin-top:8px">${grid}</div>

  <div class="keep"><h2>Pricing &amp; Market Position</h2>
    <table>
      <tr><th>List Price</th><td>${fmt(rec.price)}</td></tr>
      <tr><td>Prior Price</td><td>${rec.priorPrice ? fmt(rec.priorPrice) + (rec.priorPriceDate ? ' (' + rec.priorPriceDate + ')' : '') : 'No reduction'}</td></tr>
      <tr><td>$/Sqft</td><td>${ppsf ? '$' + ppsf : '—'}</td></tr>
      <tr><td>Tax Rate</td><td>${rec.propertyTaxRatePct ? rec.propertyTaxRatePct + '%' : '—'}${rec.annualTax ? ' · ' + fmt(rec.annualTax) + '/yr (public record)' : ''}</td></tr>
      <tr><td>Days on Market</td><td>${dom}</td></tr>
      <tr><td>Zillow Listing</td><td><a href="https://www.zillow.com${rec.url}">zillow.com${rec.url}</a></td></tr>
    </table>
    <h2>Market Context</h2>
    <p>${prose?.market || '—'}</p>
    <div class="muted" style="font-size:10pt">${rec.zestimate ? `Zestimate ${fmt(rec.zestimate)} · ` : ''}Rent estimate ${fmt(rec.rentZestimate)}/mo · ${rec.pageViewCount ?? '—'} views · ${rec.favoriteCount ?? '—'} saves</div>
  </div>

  <!-- comps flow naturally (no .keep wrapper) — the table itself stays unbreakable, the chart/intro can sit with Market Context -->
  ${compsSection}

  <h2>Value Gap &amp; Investment Scenarios</h2>
  <div class="keep"><h3>Why it trades at a discount</h3>${prose?.discountWhy || '—'}</div>
  <div class="keep"><h3>Why that is opportunity</h3>${prose?.discountOpp || '—'}</div>
  <div class="cards">
    <div class="card"><h3>Fix &amp; Flip</h3>${refLabel} ${fmt(arvLow)}–${fmt(arvHigh)} (not an ARV)<br/>Rehab: placeholder ${fmt(rehab)} — contractor bid required<br/>Equity cushion ${rec.gapToZestimate != null ? fmt(rec.gapToZestimate) : '—'}</div>
    <div class="card"><h3>Rental</h3>Rent est. ${fmt(rec.rentZestimate)}/mo<br/>Tax rate ${rec.propertyTaxRatePct ? rec.propertyTaxRatePct + '%' : '—'}${rec.annualTax ? ' · taxes ' + fmt(rec.annualTax) : ''}<br/>Yield ≈ ${rec.rentZestimate ? (rec.rentZestimate * 12 / rec.price * 100).toFixed(1) + '%' : '—'} (gross)</div>
    <div class="card"><h3>Buy &amp; Hold</h3>Discount to ${rec.zestimate ? 'Zestimate' : 'reference'} ${discountPct != null ? discountPct + '%' : '—'}<br/>Equity cushion ${rec.gapToZestimate != null ? fmt(rec.gapToZestimate) : '—'}</div>
  </div>
  <p class="muted" style="font-size:9.5pt">Scenario figures are code-derived model estimates from Zillow data — not appraisals. Full diligence required.</p>

  <h2>Risk &amp; Opportunity</h2>
  <div class="keep"><h3>Strengths</h3>${prose?.strengths || '—'}</div>
  <div class="keep"><h3>Risks</h3>${prose?.risks || '—'}</div>
  <div class="keep"><h2>Verdict</h2><p>${prose?.verdict || '—'}</p>${prose?.profiles || ''}</div>

  <h2>Next Step</h2>
  <p>This brief is one of the opportunities we flagged in ${rec.city} this month. If this analysis is useful, we deliver briefs like this on demand.</p>
  <p><strong>Starter — $199/mo:</strong> weekly decision-ready briefs for ${rec.city}. Self-serve, cancel any month, keep every brief.</p>
  <p><a href="https://apexrealtyscouts.com/checkout/starter">→ apexrealtyscouts.com/checkout/starter</a></p>
  <p class="muted">No call. No pitch. Everything runs over email.</p>

  <div class="disc">Disclaimer: This brief is informational only, generated from public listing data. It is not investment advice. Independent due diligence, inspection, and title review are required before any offer.</div>

  </body></html>`;
}

async function main() {
  const args = process.argv.slice(2);
  let enrichedFile = null, proseFile = null, out = '.', lead = 'there', noOcr = false;
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--prose') proseFile = args[++i];
    else if (args[i] === '--out') out = args[++i];
    else if (args[i] === '--lead') lead = args[++i];
    else if (args[i] === '--no-ocr') noOcr = true;
    else if (args[i] === '--photos-dir') opts.photosDir = args[++i];
    else if (!enrichedFile) enrichedFile = args[i];
  }
  if (!enrichedFile) { console.error('usage: node brief-gen.js <enriched.json> [--prose prose.json] [--lead "Name"]'); process.exit(1); }
  const rec = JSON.parse(fs.readFileSync(enrichedFile, 'utf8'));
  const prose = proseFile ? JSON.parse(fs.readFileSync(proseFile, 'utf8')) : {};
  // code-computed derived fields (deterministic; prose may cite them — QA cross-checks them)
  const reference = rec.zestimate ?? rec.compReference;
  if (reference && rec.price) {
    rec.gapToZestimate = reference - rec.price;
    rec.discountPct = Math.round((1 - rec.price / reference) * 1000) / 10;
  }
  if (rec.sqft) rec.rehabEstimate = Math.max(5000, Math.round((rec.sqft * 12) / 500) * 500);
  if (reference) { rec.arvLow = Math.round(reference * 0.9); rec.arvHigh = Math.round(reference * 1.1); }
  if (rec.gapToZestimate != null && rec.rehabEstimate != null) rec.grossSpread = Math.max(0, rec.gapToZestimate - rec.rehabEstimate);

  // photos → base64 data URIs (local files next to the enriched json or ./enriched_photos)
  // OCR GATE (§9.2): any photo containing legible text or diagrams (marketing renders,
  // floor plans, watermarked composites) is dropped — caption metadata can't catch
  // caption-less string-URL entries, OCR can. Windows.Media.Ocr via ocr-check.ps1.
  const photosDir = path.join(path.dirname(enrichedFile), opts.photosDir || 'enriched_photos');
  if (fs.existsSync(photosDir)) {
    const { execFileSync } = require('child_process');
    const ocrPs1 = path.join(__dirname, 'ocr-check.ps1');
    const files = fs.readdirSync(photosDir).filter(f => /\.jpe?g$/i.test(f)).sort();
    const flagged = new Set();
    if (!noOcr && fs.existsSync(ocrPs1)) {
      // ONE powershell/WinRT session for all photos — per-photo sessions flake.
      try {
        const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ocrPs1, photosDir], { encoding: 'utf8', timeout: 300000 });
        for (const line of out.split(/\r?\n/)) {
          const m = line.match(/^OCRTAB\t(.+?)\t([\s\S]*)$/);
          if (!m) continue;
          const [, name, text] = m;
          if (text && !text.startsWith('__OCR')) {
            flagged.add(name);
            console.log(`  ⚠ dropped photo ${name} (contains text/diagram): ${text.replace(/\s+/g, ' ').slice(0, 90)}`);
          }
        }
      } catch (e) {
        console.warn(`  ⚠ OCR gate failed (${String(e.message).slice(0, 60)}) — keeping all photos (fail-open)`);
      }
    }
    const gated = [];
    for (const f of files) {
      if (flagged.has(f)) continue;
      const b = fs.readFileSync(path.join(photosDir, f));
      gated.push('data:image/jpeg;base64,' + b.toString('base64'));
    }
    if (flagged.size) console.log(`  OCR gate: ${flagged.size} photo(s) dropped, ${gated.length} kept`);
    rec.photos = gated;
  }

  const html = buildHtml(rec, prose, lead);

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: 'networkidle0' });
  await sleep(500);
  const contentHeight = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
  const slug = `${rec.street.replace(/[^a-zA-Z0-9]+/g, '_')}_${rec.city}_${rec.state}`;
  const pdfPath = path.join(out, `Apex_Brief_${slug}.pdf`);
  await page.pdf({ path: pdfPath, format: 'Letter', printBackground: true });
  await browser.close();

  // page count + fill ratio (usable height per Letter page ≈ 1056px minus ~100px margins)
  const pdf = fs.readFileSync(pdfPath);
  const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  const usablePerPage = 1056 - 110;
  const fillRatio = pages ? contentHeight / (pages * usablePerPage) : 0;
  const pdfInfo = { pages, fillRatio, sizeMB: pdf.length / 1024 / 1024 };

  const qaErrors = qaGate(rec, prose, html, pdfInfo);
  if (qaErrors.length) {
    console.error('QA GATE FAILED:');
    for (const e of qaErrors) console.error('  ✗', e);
    process.exit(3);
  }
  console.log(`QA gate: PASS (${pdfInfo.pages} pages, fill ${(pdfInfo.fillRatio * 100).toFixed(0)}%, ${pdfInfo.sizeMB.toFixed(2)} MB, ${(rec.comps || []).length} comps)`);
  console.log(`✅ ${pdfPath}`);
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
