// lib/state.js — JSON state store with atomic writes.
// Shape: { startDate, leads: {<email>: {...}}, inboxCounts: {"YYYY-MM-DD": {"inbox": n}},
//         domainCounts: {"YYYY-MM-DD": n}, bounces: {"YYYY-MM-DD": {"domain": n}}, suppressed: [...] }
const fs = require('fs');
const path = require('path');

const STATE_FILE = path.join(__dirname, '..', 'state', 'db.json');

let cache = null;

function ensureDir() {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
}

function load() {
  if (cache) return cache;
  ensureDir();
  if (fs.existsSync(STATE_FILE)) {
    try { cache = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { cache = {}; }
  } else {
    cache = {};
  }
  cache.startDate = cache.startDate || new Date().toISOString();
  cache.leads = cache.leads || {};
  cache.inboxCounts = cache.inboxCounts || {};
  cache.domainCounts = cache.domainCounts || {};
  cache.bounces = cache.bounces || {};
  cache.suppressed = cache.suppressed || [];
  cache.log = cache.log || [];
  return cache;
}

function save() {
  ensureDir();
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 1));
  fs.renameSync(tmp, STATE_FILE);
}

const todayKey = () => new Date().toISOString().slice(0, 10);

function logEvent(msg) {
  cache.log.push({ t: new Date().toISOString(), msg });
  if (cache.log.length > 5000) cache.log = cache.log.slice(-5000);
  save();
}

module.exports = { load, save, logEvent, todayKey };
