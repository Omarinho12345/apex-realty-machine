// lib/queue.js — inbound reply queue (state/reply-queue.json).
// The watcher pushes classified replies; the reply agent (cron) reads them;
// send-reply pops them after the draft is approved and sent.
const fs = require('fs');
const path = require('path');

const QFILE = path.join(__dirname, '..', 'state', 'reply-queue.json');

function load() {
  try { return JSON.parse(fs.readFileSync(QFILE, 'utf8')); } catch { return { items: [] }; }
}
function save(q) {
  fs.mkdirSync(path.dirname(QFILE), { recursive: true });
  const tmp = QFILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(q, null, 1));
  fs.renameSync(tmp, QFILE);
}
function push(item) {
  const q = load();
  if (q.items.some((x) => x.id === item.id)) return item; // dedupe by id
  // also dedupe by conversation: same sender + same thread (UIDs change across folder moves)
  const dup = q.items.find((x) => x.from === item.from && x.threadId && x.threadId === item.threadId);
  if (dup) return dup;
  item.queuedAt = new Date().toISOString();
  q.items.push(item);
  save(q);
  return item;
}
function pop(id) {
  const q = load();
  const i = q.items.findIndex((x) => x.id === id);
  if (i === -1) return null;
  const [item] = q.items.splice(i, 1);
  save(q);
  return item;
}
function list() { return load().items; }

module.exports = { push, pop, list, load };
