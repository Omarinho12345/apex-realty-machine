#!/usr/bin/env node
// dashboard.js — ApexRealtyScouts mission control (local, zero deps)
// Serves one auto-refreshing page: scraper progress, lead pool, sequence, deliverability.
// Run: node dashboard.js   → http://localhost:8787
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.DASH_PORT || 8787;
const SCRAPER_DIR = path.join(os.homedir(), 'Desktop', 'zillow-scraper');
const ENGINE_DIR = path.join(os.homedir(), 'apex-outreach-engine');

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

function scraperStats() {
  let files = [];
  try { files = fs.readdirSync(SCRAPER_DIR).filter((f) => /^status_.*\.json$/.test(f)); } catch {}
  return files.map((f) => {
    const s = readJson(path.join(SCRAPER_DIR, f)) || {};
    const pct = s.pct != null ? s.pct : null;
    return {
      name: f.replace(/^status_|\.json$/g, '').replace(/_/g, ' '),
      phase: s.phase || '?',
      records: s.records ?? 0,
      estimatedTotal: s.estimatedTotal,
      pct,
      range: s.currentRange || '',
      page: s.currentPage,
      captchaNeeded: !!s.captchaNeeded,
      updatedAt: s.updatedAt || null,
      staleSec: s.updatedAt ? Math.round((Date.now() - new Date(s.updatedAt).getTime()) / 1000) : null,
      done: typeof pct === 'number' && pct >= 99.9,
    };
  }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

function engineStats() {
  const db = readJson(path.join(ENGINE_DIR, 'state', 'db.json')) || {};
  const leads = Object.values(db.leads || {});
  const byCity = {}, byStage = {};
  for (const l of leads) {
    const c = l.city || 'unknown'; byCity[c] = (byCity[c] || 0) + 1;
    const st = String(l.stage ?? 'fresh');
    byStage[st] = (byStage[st] || 0) + 1;
  }
  let bouncesTotal = 0;
  for (const d of Object.values(db.bounces || {})) bouncesTotal += (d && d.total) || 0;

  const queue = readJson(path.join(ENGINE_DIR, 'state', 'reply-queue.json'));
  const queueItems = Array.isArray(queue) ? queue : ((queue && queue.items) || []);
  let draftsPending = 0, draftsSent = 0;
  try {
    for (const f of fs.readdirSync(path.join(ENGINE_DIR, 'state', 'drafts'))) {
      if (!f.endsWith('.json')) continue;
      const d = readJson(path.join(ENGINE_DIR, 'state', 'drafts', f));
      if (!d) continue;
      if (d.category === 'TEST') continue;
      if (d.status === 'sent') draftsSent++; else draftsPending++;
    }
  } catch {}

  let teasers = [];
  try { teasers = fs.readdirSync(path.join(ENGINE_DIR, 'teasers')).filter((f) => f.endsWith('.json')).map((f) => f.replace('.json', '')); } catch {}

  // send volume (campaign emails 1-4 + brief deliveries)
  const dayKey = new Date().toISOString().slice(0, 10);
  let sentTotal = 0, sentToday = 0;
  const byDay = {};
  for (const [d, n] of Object.entries(db.domainCounts || {})) {
    sentTotal += n || 0;
    byDay[d] = n || 0;
    if (d === dayKey) sentToday = n || 0;
  }
  const inboxToday = (db.inboxCounts || {})[dayKey] || {};

  return {
    leadsTotal: leads.length,
    suppressed: (db.suppressed || []).length,
    bouncesTotal,
    byCity, byStage,
    queuePending: queueItems.length,
    draftsPending, draftsSent,
    teasers,
    sentTotal, sentToday, byDay, inboxToday,
  };
}

let cache = null;
function stats() {
  // throttle disk reads to 1/sec
  if (cache && Date.now() - cache.at < 1000) return cache.v;
  const v = { time: new Date().toISOString(), scrapers: scraperStats(), engine: engineStats() };
  cache = { at: Date.now(), v };
  return v;
}

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Apex Mission Control</title>
<style>
  :root { bg:#0d1117; card:#161b22; edge:#30363d; fg:#e6edf3; dim:#8b949e; acc:#58a6ff; good:#3fb950; warn:#d29922; bad:#f85149; }
  * { box-sizing:border-box; margin:0; }
  body { background:#0d1117; color:#e6edf3; font:14px/1.5 -apple-system,'Segoe UI',Roboto,sans-serif; padding:24px; }
  h1 { font-size:18px; letter-spacing:.5px; margin-bottom:2px; }
  .sub { color:#8b949e; font-size:12px; margin-bottom:20px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(340px,1fr)); gap:14px; }
  .card { background:#161b22; border:1px solid #30363d; border-radius:10px; padding:16px; }
  .card h2 { font-size:12px; text-transform:uppercase; letter-spacing:1.5px; color:#8b949e; margin-bottom:12px; }
  .big { font-size:34px; font-weight:700; }
  .row { display:flex; justify-content:space-between; gap:10px; margin:6px 0; }
  .dim { color:#8b949e; }
  .bar { height:10px; background:#21262d; border-radius:5px; overflow:hidden; margin:8px 0 4px; }
  .bar > i { display:block; height:100%; background:#58a6ff; border-radius:5px; transition:width .6s; }
  .bar.done > i { background:#3fb950; }
  .pill { display:inline-block; padding:2px 9px; border-radius:99px; font-size:11.5px; border:1px solid #30363d; margin:2px 3px 2px 0; }
  .pill.ok { color:#3fb950; border-color:#238636; } .pill.warn { color:#d29922; border-color:#9e6a03; }
  .pill.bad { color:#f85149; border-color:#b62324; } .pill.acc { color:#58a6ff; border-color:#1f6feb; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  td { padding:4px 2px; border-top:1px solid #21262d; }
  td:last-child { text-align:right; color:#8b949e; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:7px; background:#3fb950; }
  @keyframes pulse { 50% { opacity:.35; } }
  .live .dot { animation:pulse 1.6s infinite; background:#58a6ff; }
</style></head><body>
<h1>◈ APEX MISSION CONTROL</h1>
<div class="sub" id="upd">loading…</div>
<div class="grid">
  <div class="card" id="c-scraper"><h2>Scraper</h2><div id="scrapers">—</div></div>
  <div class="card"><h2>Lead Pool</h2>
    <div class="big" id="leads">—</div><div class="dim">verified leads in machine</div>
    <div style="margin-top:8px" id="funnel"></div>
    <div style="margin-top:12px"><span class="dim">by city</span><div id="cities">—</div></div>
    <div style="margin-top:10px"><span class="dim">teaser coverage</span><div id="teasers">—</div></div>
  </div>
  <div class="card"><h2>Sequence & Replies</h2>
    <table id="seq"></table>
    <div id="draftnote" class="dim" style="margin-top:8px;font-size:12px"></div>
  </div>
  <div class="card"><h2>Deliverability Health</h2>
    <table id="deliv"></table>
    <div id="healthnote" style="margin-top:10px"></div>
  </div>
  <div class="card"><h2>Send Volume</h2>
    <div style="display:flex;gap:28px;margin-bottom:6px">
      <div><div class="big" id="sentToday">—</div><div class="dim">sent today (campaign)</div></div>
      <div><div class="big" id="sentTotal">—</div><div class="dim">all-time campaign sends</div></div>
    </div>
    <div style="margin:10px 0 4px"><span class="dim">inbox usage today (cap 25 each at full ramp)</span><div id="inboxes"></div></div>
    <div style="margin-top:10px"><span class="dim">last 7 days</span><table id="byday"></table></div>
  </div>
</div>
<script>
async function tick() {
  try {
    const s = await (await fetch('/api')).json();
    document.getElementById('upd').textContent = 'live · updated ' + new Date(s.time).toLocaleTimeString() + ' · refresh 3s';

    // scrapers
    const sc = document.getElementById('scrapers');
    if (!s.scrapers.length) sc.innerHTML = '<div class="dim">no scrape runs found (status_*.json)</div>';
    else sc.innerHTML = s.scrapers.map(r => {
      const live = r.staleSec != null && r.staleSec < 90;
      const pct = r.pct == null ? '?' : r.pct.toFixed(1);
      const cls = r.done ? 'done' : '';
      const cap = r.captchaNeeded ? '<span class="pill bad">CAPTCHA NEEDED</span>' :
                  (live ? '<span class="pill acc">LIVE</span>' : (r.done ? '<span class="pill ok">DONE</span>' : '<span class="pill">idle</span>'));
      return '<div style="margin-bottom:14px"><div class="row"><b><span class="'+(live?'live':'')+'"><i class="dot"></i></span>'+r.name+'</b><span>'+cap+'</span></div>'
        + '<div class="bar '+cls+'"><i style="width:'+(r.pct||0)+'%"></i></div>'
        + '<div class="row dim"><span>'+r.records.toLocaleString()+' records'+(r.estimatedTotal?' / '+r.estimatedTotal.toLocaleString():'')+'</span><span>'+pct+'% · range $'+r.range+' · pg '+(r.page??'—')+'</span></div></div>';
    }).join('');

    // pool
    document.getElementById('leads').textContent = s.engine.leadsTotal.toLocaleString();
    const cities = Object.entries(s.engine.byCity).sort((a,b)=>b[1]-a[1]);
    document.getElementById('cities').innerHTML = cities.slice(0,6).map(([c,n])=>'<span class="pill">'+c+': '+n+'</span>').join('');
    // funnel state: fresh / in sequence / replied
    const st = s.engine.byStage || {};
    const num = (k) => st[k] || 0;
    const fresh = num('0') + num('undefined') + num('null');
    const inSeq = num('1') + num('2') + num('3');
    const replied = num('REPLIED') + num('REPLIED_TO') + num('brief_sent') + num('negotiating');
    document.getElementById('funnel').innerHTML =
      '<span class="pill acc">fresh: '+fresh+'</span>' +
      '<span class="pill">in sequence: '+inSeq+'</span>' +
      '<span class="pill ok">replied: '+replied+'</span>';
    const t = s.engine.teasers;
    document.getElementById('teasers').innerHTML = t.length ? t.map(x=>'<span class="pill ok">'+x+'</span>').join('') : '<span class="pill warn">none</span>';

    // sequence
    document.getElementById('seq').innerHTML = [
      ['Reply queue (pending)', s.engine.queuePending],
      ['Drafts awaiting approval', s.engine.draftsPending],
      ['Drafts sent', s.engine.draftsSent],
    ].map(([k,v])=>'<tr><td>'+k+'</td><td>'+v+'</td></tr>').join('');
    document.getElementById('draftnote').textContent = s.engine.draftsPending > 0 ? '→ review in Hermes chat, send with: node index.js send-reply <draft>' : '';

    // deliverability
    document.getElementById('deliv').innerHTML = [
      ['Bounces (all time)', s.engine.bouncesTotal],
      ['Suppressed addresses', s.engine.suppressed],
    ].map(([k,v])=>'<tr><td>'+k+'</td><td>'+v+'</td></tr>').join('');
    const rate = s.engine.leadsTotal ? (s.engine.bouncesTotal/Math.max(1,s.engine.leadsTotal+s.engine.bouncesTotal)*100) : 0;
    const okRate = rate < 3;
    document.getElementById('healthnote').innerHTML =
      '<span class="pill '+(okRate?'ok':'bad')+'">'+rate.toFixed(1)+'% bounce rate'+(okRate?' · guardrail OK':' · OVER 3% — pacing will back off')+'</span>';

    // send volume
    document.getElementById('sentToday').textContent = s.engine.sentToday;
    document.getElementById('sentTotal').textContent = s.engine.sentTotal;
    const inb = s.engine.inboxToday || {};
    const keys = Object.keys(inb);
    document.getElementById('inboxes').innerHTML = keys.length ? keys.map(k => {
      const n = inb[k] || 0, pctW = Math.min(100, (n/25)*100);
      const color = n >= 25 ? '#f85149' : '#58a6ff';
      return '<div style="margin:5px 0"><div class="row" style="font-size:12.5px"><span>'+k.split('@')[0]+'@</span><span>'+n+'/25</span></div>'
        + '<div class="bar"><i style="width:'+pctW+'%;background:'+color+'"></i></div></div>';
    }).join('') : '<div class="dim">no sends today yet</div>';
    const days = Object.entries(s.engine.byDay || {}).sort((a,b)=>a[0].localeCompare(b[0])).slice(-7);
    document.getElementById('byday').innerHTML = days.length ? days.map(([d,n]) =>
      '<tr><td>'+d+'</td><td>'+n+'</td></tr>').join('') : '<tr><td class="dim">—</td><td>—</td></tr>';
  } catch(e) { document.getElementById('upd').textContent = 'fetch failed: ' + e.message; }
}
tick(); setInterval(tick, 3000);
</script></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/api') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(stats()));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(PAGE);
});

server.listen(PORT, () => console.log(`◈ Apex mission control → http://localhost:${PORT}`));
