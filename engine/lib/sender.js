// lib/sender.js — Titan SMTP via nodemailer. Round-robin across inboxes with per-inbox
// daily caps, in-thread follow-ups (In-Reply-To/References), adaptive pacing by bounce rate.
const nodemailer = require('nodemailer');
const config = require('./config');
const state = require('./state');

const transports = new Map(); // addr -> transport

function transportFor(inbox) {
  if (!transports.has(inbox.addr)) {
    transports.set(inbox.addr, nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      auth: { user: inbox.addr, pass: inbox.pass },
      connectionTimeout: 20000,
      greetingTimeout: 20000,
    }));
  }
  return transports.get(inbox.addr);
}

const dayKey = () => state.todayKey();

function countFor(inbox, day = dayKey()) {
  return (state.load().inboxCounts[day] && state.load().inboxCounts[day][inbox.addr]) || 0;
}

function domainBouncePct(day = dayKey()) {
  const db = state.load();
  const sent = (db.domainCounts[day] || 0);
  const bounced = (db.bounces[day] && db.bounces[day].total) || 0;
  if (!sent) return 0;
  return (bounced / sent) * 100;
}

// Week-based ramp: wk1 = rampStartCap, wk2 = ~2x, wk3+ = full cap. Bounce throttle overrides.
function effectiveCap(inbox, day = dayKey()) {
  const db = state.load();
  const start = new Date(db.startDate);
  const now = new Date();
  const week = Math.floor((now - start) / (7 * 24 * 3600 * 1000)) + 1;
  let cap = config.capPerInbox;
  if (week === 1) cap = Math.max(1, Math.round(config.rampStartCap));
  else if (week === 2) cap = Math.max(config.rampStartCap, Math.round(config.capPerInbox * 0.5));

  // Adaptive pacing: if domain bounce rate exceeds threshold, step back toward ~30/day total.
  if (domainBouncePct(day) > config.throttleBouncePct) {
    const totalToday = Object.values(db.inboxCounts[day] || {}).reduce((a, b) => a + b, 0);
    if (totalToday >= 30) cap = Math.min(cap, Math.max(1, Math.round(config.capPerInbox * 0.3)));
  }
  return cap;
}

// Pick inbox with the fewest sends today (round-robin by usage).
function pickInbox(day = dayKey()) {
  const usable = config.inboxes.filter((i) => countFor(i, day) < effectiveCap(i, day));
  if (!usable.length) return null;
  usable.sort((a, b) => countFor(a, day) - countFor(b, day));
  return usable[0];
}

// Send one email. vars: merge fields incl. {threadId} for follow-ups.
async function sendMail(inbox, to, subject, body, opts = {}) {
  const transport = transportFor(inbox);
  const msg = {
    from: `"${opts.fromName || 'ApexRealtyScouts'}" <${inbox.addr}>`,
    to,
    subject,
    text: body,
  };
  if (opts.threadId) {
    msg.inReplyTo = opts.threadId;
    msg.references = opts.threadId;
  }
  if (opts.attach) {
    msg.attachments = (Array.isArray(opts.attach) ? opts.attach : [opts.attach]).map((a) =>
      typeof a === 'string' ? { path: a } : a);
  }
  const info = await transport.sendMail(msg);
  return info.messageId;
}

module.exports = { sendMail, pickInbox, countFor, effectiveCap, domainBouncePct };
