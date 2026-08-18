// lib/watcher.js — IMAP poll: detect human replies ("send it") and bounces (NDRs),
// auto-suppress bounced addresses, count per-domain bounce rate.
const { ImapFlow } = require('imapflow');
const config = require('./config');
const state = require('./state');
const { alert } = require('./notify');

const BOUNCE_FROM = /(mailer-daemon|postmaster|mail delivery system)/i;
const BOUNCE_SUBJECT = /(undeliverable|delivery (status )?notification|failure notice|returned mail|mail delivery failed|non[- ]delivery)/i;
const BOUNCE_BODY = /(550\s+5\.1\.1|554\s+5\.4\.7|final-recipient:|diagnostic-code:|permanent failure|recipient address rejected)/i;

function extractRecipient(text) {
  const m = text.match(/Final-Recipient:\s*rfc822;\s*([^\s;]+)/i)
    || text.match(/X-Failed-Recipients:\s*([^\s;]+)/i)
    || text.match(/To:\s*<([^>]+@[^>]+)>/i);
  return m ? m[1].toLowerCase() : null;
}

async function pollInbox(inbox) {
  const client = new ImapFlow({
    host: config.imap.host,
    port: config.imap.port,
    secure: true,
    auth: { user: inbox.addr, pass: inbox.pass },
    logger: false,
  });
  const found = { replies: [], bounces: [] };
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      // Unseen mail from the last 14 days
      const since = new Date(Date.now() - 14 * 24 * 3600 * 1000);
      for await (const msg of client.fetch({ seen: false, since }, { envelope: true, source: true })) {
        let source = '';
        try { source = msg.source ? msg.source.toString('utf8') : ''; } catch { source = ''; }
        const env = msg.envelope || {};
        const from = ((env.from || [])[0] || {}).address || '';
        const subject = env.subject || '';
        const ourAddrs = config.inboxes.map((i) => i.addr.toLowerCase());
        const isBounce = BOUNCE_FROM.test(from) || BOUNCE_SUBJECT.test(subject) || BOUNCE_BODY.test(source);
        const isOurOwn = ourAddrs.includes(from.toLowerCase());

        if (isBounce && !isOurOwn) {
          const victim = extractRecipient(source + ' ' + subject) || '';
          found.bounces.push({ from: inbox.addr, victim, subject: subject.slice(0, 80) });
        } else if (!isBounce && !isOurOwn && /^re:/i.test(subject)) {
          const bodyText = (source.match(/^([\s\S]*?)(?=\r?\n--|$)/) || [''])[0].slice(0, 400);
          found.replies.push({ inbox: inbox.addr, from, subject, snippet: bodyText.replace(/\s+/g, ' ').slice(0, 300) });
        }
        // Mark processed as seen so we don't re-fire alerts
        await client.messageFlagsAdd(msg.uid, ['\\Seen'], { uid: true }).catch(() => {});
      }
    } finally {
      lock.release();
    }
  } catch (e) {
    console.error(`[watcher] ${inbox.addr} failed:`, e.message);
  } finally {
    await client.logout().catch(() => {});
  }
  return found;
}

async function pollAll() {
  const db = state.load();
  const day = state.todayKey();
  const results = [];
  for (const inbox of config.inboxes) {
    const r = await pollInbox(inbox);
    for (const b of r.bounces) {
      if (b.victim) {
        if (db.leads[b.victim]) {
          db.leads[b.victim].suppressed = true;
          db.leads[b.victim].bounceCount = (db.leads[b.victim].bounceCount || 0) + 1;
        }
        if (!db.suppressed.includes(b.victim)) db.suppressed.push(b.victim);
      }
      db.bounces[day] = db.bounces[day] || { total: 0 };
      db.bounces[day].total = (db.bounces[day].total || 0) + 1;
      const domain = b.victim.split('@')[1] || 'unknown';
      db.bounces[day][domain] = (db.bounces[day][domain] || 0) + 1;
      await alert(`💥 BOUNCE (${inbox.addr}): ${b.victim || 'unknown'} — suppressed. Day bounce count: ${db.bounces[day].total}`);
    }
    for (const r of r.replies) {
      const lead = Object.values(db.leads).find((l) => l.email === r.from.toLowerCase());
      const who = lead ? lead.first + ' ' + (lead.company || '') : r.from;
      if (lead) { lead.stage = 'REPLIED'; lead.repliedAt = new Date().toISOString(); }
      const isSendIt = /\bsend it\b/i.test(r.snippet);
      await alert(`📬 REPLY from ${who} (${r.from})${isSendIt ? ' — "SEND IT" 🎯' : ''}\nSubject: ${r.subject}\nSnippet: ${r.snippet}`);
    }
    results.push({ inbox: inbox.addr, replies: r.replies.length, bounces: r.bounces.length });
  }
  state.save();
  return results;
}

module.exports = { pollAll };
