#!/usr/bin/env node
// apex-outreach-engine — CLI
//   node index.js dry-run                  preview what would send today (no SMTP)
//   node index.js send-due                 send due emails now (respects caps, staggers)
//   node index.js watch                    one IMAP poll cycle (replies + bounces)
//   node index.js watch-queue              poll + dump reply queue as JSON (reply-agent cron)
//   node index.js drafts                   list reply drafts awaiting approval
//   node index.js send-reply <draftFile>   send an approved reply draft (in-thread)
//   node index.js import-leads <file.csv>  import + free-verify leads
//   node index.js test-send <to> [inbox#]  send a test Email-1 to your own address
const fs = require('fs');
const path = require('path');
const config = require('./lib/config');
const state = require('./lib/state');
const queue = require('./lib/queue');
const { verify } = require('./lib/verify');
const { fill, SEQUENCE, DAYS } = require('./lib/templates');
const sender = require('./lib/sender');
const { pollAll } = require('./lib/watcher');
const { alert } = require('./lib/notify');

const cmd = process.argv[2];
const arg = process.argv[3];

function teaserFor(city) {
  if (!city) return null;
  const f = path.join(config.teasersDir, `${city.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`);
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

function varsFor(lead, teaser) {
  return {
    'First Name': lead.first,
    'Company Name': lead.company,
    'City': lead.city,
    'Teaser List Price': teaser ? teaser.listPrice : '',
    'Teaser ARV': teaser ? teaser.arv : '',
    'Teaser Deviation': teaser ? teaser.deviation : '',
    'Teaser Rehab': teaser ? teaser.rehab : '',
    'Sender First Name': config.senderFirstName,
  };
}

// --- dry-run ---------------------------------------------------------------
async function dryRun() {
  const db = state.load();
  const due = Object.values(db.leads).filter((l) =>
    !l.suppressed && typeof l.stage === 'number' && l.stage < SEQUENCE.length &&
    (!l.nextAt || new Date(l.nextAt) <= new Date()));
  const withTeaser = due.filter((l) => teaserFor(l.city));
  const noTeaser = due.filter((l) => !teaserFor(l.city));
  console.log(`Leads: ${Object.keys(db.leads).length} | suppressed: ${db.suppressed.length}`);
  console.log(`Due today: ${due.length} | with teaser: ${withTeaser.length} | missing teaser (skipped): ${noTeaser.length}`);
  for (const l of withTeaser.slice(0, 12)) {
    const t = teaserFor(l.city);
    const inbox = sender.pickInbox();
    const cap = inbox ? sender.effectiveCap(inbox) : 0;
    console.log(`  → ${l.email} (${l.city}) stage ${l.stage + 1}/${SEQUENCE.length} via ${inbox ? inbox.addr : 'NO CAPACITY'} (cap ${cap}) | ${t.listPrice} / ARV ${t.arv} / ${t.deviation}`);
  }
  if (withTeaser.length > 12) console.log(`  … and ${withTeaser.length - 12} more`);
  const totals = {};
  for (const i of config.inboxes) totals[i.addr] = `${sender.countFor(i)}/${sender.effectiveCap(i)}`;
  console.log('Inbox usage today:', totals);
}

// --- send-due --------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendDue() {
  const db = state.load();
  const day = state.todayKey();
  db.domainCounts[day] = db.domainCounts[day] || 0;
  let sent = 0;
  for (const l of Object.values(db.leads)) {
    if (l.suppressed || typeof l.stage !== 'number' || l.stage >= SEQUENCE.length) continue;
    if (l.nextAt && new Date(l.nextAt) > new Date()) continue;
    const teaser = teaserFor(l.city);
    if (!teaser) { console.log(`skip (no teaser): ${l.email}`); continue; }
    const inbox = sender.pickInbox(day);
    if (!inbox) { console.log('Daily caps reached — stopping.'); break; }
    const tpl = SEQUENCE[l.stage];
    const body = fill(tpl.body, varsFor(l, teaser));
    const subject = fill(tpl.subject, varsFor(l, teaser));
    try {
      const messageId = await sender.sendMail(inbox, l.email, subject, body, { threadId: l.threadId });
      l.threadId = messageId;
      l.stage += 1;
      l.sentAt = l.sentAt || [];
      l.sentAt.push(new Date().toISOString());
      l.nextAt = new Date(Date.now() + DAYS[Math.min(l.stage, DAYS.length - 1)] * 24 * 3600 * 1000).toISOString();
      db.inboxCounts[day] = db.inboxCounts[day] || {};
      db.inboxCounts[day][inbox.addr] = (db.inboxCounts[day][inbox.addr] || 0) + 1;
      db.domainCounts[day] += 1;
      console.log(`sent [${l.stage}/${SEQUENCE.length}] ${l.email} via ${inbox.addr}`);
      sent++;
      state.save();
      // micro-jitter only: macro spacing comes from the 30-min cron cadence.
      // (was 3s–6min — combined with the cron's 10-min script cap it truncated every batch)
      await sleep(3000 + Math.random() * 87000); // stagger 3s–90s
    } catch (e) {
      console.error(`FAIL ${l.email}:`, e.message);
      state.logEvent(`send fail ${l.email}: ${e.message}`);
    }
  }
  await alert(`📤 Sent ${sent} email(s) today (${db.domainCounts[day]} total today).`);
}

// --- import-leads ----------------------------------------------------------
function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells = [];
    let cur = '', inQ = false;
    for (const ch of line) {
      if (ch === '"') inQ = !inQ;
      else if (ch === ',' && !inQ) { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    rows.push(cells.map((c) => c.trim()));
  }
  return rows;
}

async function importLeads(file) {
  const db = state.load();
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  const header = rows[0].map((h) => h.toLowerCase());
  const idx = (name) => header.indexOf(name);
  const need = ['email'];
  if (idx('email') === -1) { console.error('CSV must have an "email" column'); process.exit(1); }
  const map = {
    first: ['first name', 'firstname', 'first'],
    company: ['company', 'company name'],
    email: ['email'],
    city: ['city', 'location'],
    title: ['title', 'job title', 'position'],
  };
  const get = (row, names) => {
    for (const n of names) {
      const i = idx(n);
      if (i !== -1 && row[i]) return row[i];
    }
    return '';
  };
  let imported = 0, rejected = 0;
  const reasons = {};
  // Batch-verify ALL emails up front (SMTP probes, concurrency 5) — the vendored
  // verifier caches MX/catch-all per domain, so one pass beats per-lead sequential.
  const { verifyBatch, verdict } = require('./lib/verify');
  const recs = [];
  for (const row of rows.slice(1)) {
    if (!row[idx('email')]) continue;
    recs.push({
      first: get(row, map.first),
      company: get(row, map.company),
      email: get(row, map.email).toLowerCase(),
      city: get(row, map.city),
      title: get(row, map.title),
      stage: 0, nextAt: new Date().toISOString(),
    });
  }
  console.log(`Verifying ${recs.length} emails (syntax + disposable + role + MX + SMTP)...`);
  const { byEmail, summary } = await verifyBatch(recs.map((r) => r.email));
  for (const rec of recs) {
    const v = verdict(byEmail.get(rec.email));
    if (!v.ok) { rejected++; reasons[v.reason] = (reasons[v.reason] || 0) + 1; continue; }
    if (db.leads[rec.email]) { rejected++; reasons.duplicate = (reasons.duplicate || 0) + 1; continue; }
    db.leads[rec.email] = rec;
    imported++;
  }
  state.save();
  console.log(`Imported ${imported} leads from ${file}`);
  console.log('Rejected:', rejected, reasons);
  console.log(`Verifier: ${summary.total} checked | ${summary.valid} valid | ${summary.risky} risky | ${summary.unknown} unknown | ${summary.invalid} invalid | ${summary.disposable} disposable | ${summary.role} role`);
}

// --- test-send -------------------------------------------------------------
async function testSend(to, inboxIdx = 1) {
  const inbox = config.inboxes[Number(inboxIdx) - 1] || config.inboxes[0];
  const teaser = teaserFor('Dayton');
  const lead = { first: 'Omar', company: 'ApexRealtyScouts', city: 'Dayton', email: to };
  const body = fill(SEQUENCE[0].body, varsFor(lead, teaser));
  const subject = fill(SEQUENCE[0].subject, varsFor(lead, teaser));
  const id = await sender.sendMail(inbox, to, subject, body, { fromName: config.senderFirstName });
  console.log(`Test email sent from ${inbox.addr} to ${to} — messageId ${id}`);
}

// --- reply agent commands ---------------------------------------------------
// watch-queue: poll inboxes (Tier-0 rails run) + write the reply queue to state/queue-dump.json
// (stdout stays clean for the cron agent — watcher logs would pollute inline JSON).
async function watchQueue() {
  const r = await pollAll();
  const q = queue.list();
  const dump = { poll: r, queued: q.length, items: q };
  fs.writeFileSync(path.join(config.root, 'state', 'queue-dump.json'), JSON.stringify(dump, null, 1));
  console.log(`Poll done. Queue: ${q.length} item(s) → state/queue-dump.json`);
}
// drafts: list reply drafts awaiting approval.
function listDrafts() {
  const dir = path.join(config.root, 'state', 'drafts');
  if (!fs.existsSync(dir)) { console.log('no drafts dir'); return []; }
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      out.push({ file: f, status: d.status || 'pending', to: d.to, subject: d.subject, category: d.category, createdAt: d.createdAt });
    } catch {}
  }
  out.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  for (const d of out) console.log(`${d.status === 'sent' ? '✅' : '⏳'} ${d.file} | ${d.category} | to ${d.to} | ${d.subject}`);
  return out;
}
// send-reply <draftFile>: send an approved draft in-thread from the original inbox.
async function sendReplyDraft(draftFile) {
  const dir = path.join(config.root, 'state', 'drafts');
  const file = path.join(dir, draftFile.replace(/\.json$/, '') + '.json');
  if (!fs.existsSync(file)) { console.error('draft not found:', file); process.exit(1); }
  const draft = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (draft.status === 'sent') { console.error('draft already sent'); process.exit(1); }
  const db = state.load();
  const toLower = String(draft.to || '').toLowerCase();
  if (db.suppressed.includes(toLower)) { console.error(`REFUSED: ${toLower} is suppressed (${db.leads[toLower] && db.leads[toLower].suppressReason || 'bounce/optout'})`); process.exit(1); }
  const inbox = config.inboxes.find((i) => i.addr === draft.inbox) || config.inboxes[0];
  const id = await sender.sendMail(inbox, draft.to, draft.subject, draft.body, { fromName: 'Johan', threadId: draft.threadId || undefined, attach: draft.attach });
  draft.status = 'sent';
  draft.sentAt = new Date().toISOString();
  draft.messageId = id;
  fs.writeFileSync(file, JSON.stringify(draft, null, 1));
  if (draft.queueId) queue.pop(draft.queueId); // remove from pending queue
  if (db.leads[toLower]) { db.leads[toLower].stage = 'REPLIED_TO'; db.leads[toLower].repliedAt = new Date().toISOString(); state.save(); }
  console.log(`✅ Reply sent from ${inbox.addr} to ${draft.to} — messageId ${id}`);
}

// queue-drop <id>: remove a processed item (after escalation/drop). Drafted items stay
// until send-reply sends them (it pops on success).
function queueDrop(id) {
  const item = queue.pop(id);
  console.log(item ? `Dropped queue item ${id}` : `No queue item ${id}`);
}

(async () => {
  switch (cmd) {
    case 'dry-run': await dryRun(); break;
    case 'send-due': await sendDue(); break;
    case 'watch': {
      const r = await pollAll();
      console.log('Poll results:', JSON.stringify(r));
      break;
    }
    case 'watch-queue': await watchQueue(); break;
    case 'drafts': listDrafts(); break;
    case 'queue-drop':
      if (!arg) { console.error('usage: node index.js queue-drop <id>'); process.exit(1); }
      queueDrop(arg);
      break;
    case 'send-reply':
      if (!arg) { console.error('usage: node index.js send-reply <draftFile>'); process.exit(1); }
      await sendReplyDraft(arg);
      break;
    case 'import-leads':
      if (!arg) { console.error('usage: node index.js import-leads <file.csv>'); process.exit(1); }
      await importLeads(arg);
      break;
    case 'test-send':
      if (!arg) { console.error('usage: node index.js test-send <to> [inbox#]'); process.exit(1); }
      await testSend(arg, process.argv[4]);
      break;
    default:
      console.log('usage: node index.js <dry-run|send-due|watch|watch-queue|drafts|queue-drop <id>|send-reply <draft>|import-leads <csv>|test-send <to> [inbox#]>');
  }
})().catch((e) => { console.error(e); process.exit(1); });
