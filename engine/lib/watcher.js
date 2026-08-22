// lib/watcher.js — IMAP poll: classify inbound mail and route it.
//
// TIER 0 rails (pure code, never LLM — instant, mechanical, non-negotiable):
//   bounce   → suppress victim, count per-domain, alert
//   legal    → suppress lead, alert escalate (never reply)
//   optout   → suppress lead, one-line confirmation if civil, alert
//   ooo      → ignore silently (out-of-office is NOT engagement)
//   referral → queue as escalation candidate (auto-responder names another contact)
// Everything else → reply queue for the LLM reply agent (cron, approval mode).
const { ImapFlow } = require('imapflow');
const config = require('./config');
const state = require('./state');
const queue = require('./queue');
const sender = require('./sender');
const { alert } = require('./notify');

const BOUNCE_FROM = /(mailer-daemon|postmaster|mail delivery system)/i;
const BOUNCE_SUBJECT = /(undeliverable|delivery (status )?notification|failure notice|returned mail|mail delivery failed|non[- ]delivery)/i;
const BOUNCE_BODY = /(550\s+5\.1\.1|554\s+5\.4\.7|final-recipient:|diagnostic-code:|permanent failure|recipient address rejected)/i;

const OPTOUT_RE = /\b(unsubscribe|opt[- ]?out|remove me|take me off|stop (sending|emailing|contacting)|don'?t (contact|email) me|no more (emails|contact))\b/i;
const OOO_RE = /\b(out of office|auto[- ]?reply|automatic reply|vacation|away from|on (holiday|leave)|currently unavailable|will be back|returning (on|the))\b/i;
const LEGAL_RE = /\b(legal action|can[- ]?spam|canspam|gdpr|attorney|lawyer|sue(ing)?|solicitor|spam complaint|registrar)\b/i;
const REFERRAL_RE = /(for|please|reach|contact|email).{0,60}@[a-z0-9.-]+\.[a-z]{2,}/i;
const FOREIGN_EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const CIVIL_RE = /\b(thanks|thank you|appreciate|please|sorry|kind regards)\b/i;
const SEND_IT_RE = /\b(send it|send it over|send (me )?(the )?brief|yes please|yes|(?<!not )(sure|interested)|i'?m in|let me see|would love|free brief|want (the )?brief|give me (the )?brief|go ahead|sounds good|looks? good|deal)\b/i;

// decode quoted-printable (Gmail/Outlook quote blocks) — soft breaks (=CRLF) and =XX escapes.
// Without this, regexes see split lines like 'research@apexrealtyintel.co' + 'm> wrote:'
// which defeats both the quote-cut and the own-address exclusion.
function decodeQP(s) {
  return String(s || '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
}

function classify({ from, subject, source }) {
  if (BOUNCE_FROM.test(from) || BOUNCE_SUBJECT.test(subject) || BOUNCE_BODY.test(source)) return 'bounce';
  const src = decodeQP(source);
  const text = (subject + ' ' + src).slice(0, 3000);
  if (LEGAL_RE.test(text)) return 'legal';
  if (OPTOUT_RE.test(text)) return 'optout';
  if (OOO_RE.test(text)) return 'ooo';
  // Referral checks run on the BODY ONLY (headers stripped) — raw source contains
  // 'Received: ... for <addr>' lines that false-positive the pattern on any real mail.
  // A quoted original also embeds OUR OWN address — exclude our own from the foreign-email test.
  const body = snippetOf(src, 1200);
  const ourAddrs = config.inboxes.map((i) => i.addr.toLowerCase());
  const foreignEmail = (body.match(FOREIGN_EMAIL_RE) || []).find((a) => !ourAddrs.includes(a.toLowerCase()));
  if (REFERRAL_RE.test(subject + ' ' + body) && foreignEmail) return 'referral';
  return 'reply';
}

function extractRecipient(text) {
  const m = text.match(/Final-Recipient:\s*rfc822;\s*([^\s;]+)/i)
    || text.match(/X-Failed-Recipients:\s*([^\s;]+)/i)
    || text.match(/To:\s*<([^>]+@[^>]+)>/i);
  return m ? m[1].toLowerCase() : null;
}

// Plain-text snippet for the LLM: headers stripped, quoted history stripped.
function snippetOf(source, len = 400) {
  const lines = String(source || '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length && !/^\s*$/.test(lines[i])) i++; // skip headers
  const body = [];
  for (; i < lines.length; i++) {
    const ln = lines[i].trim();
    // quoted-history cut: ">" quotes, "On ... wrote:" (Gmail/Outlook), signatures, MIME parts
    if (/^>/.test(ln) || /^On .+ wrote:/i.test(ln) || /^-{2,}$/.test(ln)) break;
    if (/^(--[a-z0-9]+$|Content-(Type|Transfer-Encoding):|MIME-Version:)/i.test(ln)) continue;
    body.push(ln);
  }
  return body.join(' ').replace(/\s+/g, ' ').trim().slice(0, len);
}

function suppressLead(email, reason) {
  const db = state.load();
  const e = String(email || '').toLowerCase();
  if (!e) return;
  if (db.leads[e]) {
    db.leads[e].suppressed = true;
    db.leads[e].suppressReason = reason;
    db.leads[e].suppressedAt = new Date().toISOString();
  }
  if (!db.suppressed.includes(e)) db.suppressed.push(e);
  state.save();
}

async function pollInbox(inbox) {
  const client = new ImapFlow({
    host: config.imap.host,
    port: config.imap.port,
    secure: true,
    auth: { user: inbox.addr, pass: inbox.pass },
    logger: false,
  });
  const found = { replies: [], bounces: [], optouts: 0, ooos: 0, legals: 0, referrals: 0 };
  try {
    await client.connect();
    // index known leads + our sent thread ids ONCE per inbox
    const db0 = state.load();
    const leadsByEmail = new Map(Object.values(db0.leads).map((l) => [l.email, l]));
    const threadIds = new Set(Object.values(db0.leads).map((l) => l.threadId).filter(Boolean));
    const since = new Date(Date.now() - 14 * 24 * 3600 * 1000);

    // SPAM SWEEP: Titan's filter sometimes misfiles real replies — and Titan's IMAP MOVE is
    // a silent no-op (resolves without moving), so matched mail is PROCESSED INLINE here:
    // queued/handled like an INBOX reply, marked seen, moved only as best-effort cosmetics.
    try {
      const spamLock = await client.getMailboxLock('Spam');
      try {
        const spamUids = await client.search({ seen: false, since });
        for (const uid of spamUids) {
          const m = await client.fetchOne(String(uid), { uid: true, envelope: true, source: true });
          const sEnv = m.envelope || {};
          const sFrom = ((sEnv.from || [])[0] || {}).address || '';
          const sRefs = [sEnv.inReplyTo, ...(sEnv.references || [])].filter(Boolean);
          const sLeadByThread = Object.values(db0.leads).find((l) => l.threadId && sRefs.includes(l.threadId)) || null;
          const sLead = leadsByEmail.get(sFrom.toLowerCase()) || sLeadByThread;
          if (!sLeadByThread && !leadsByEmail.get(sFrom.toLowerCase())) continue;
          const sSrc = m.source ? m.source.toString('utf8') : '';
          const sKind = classify({ from: sFrom, subject: sEnv.subject || '', source: sSrc });
          const sSnip = snippetOf(sSrc, 1200);
          const sIsSendIt = SEND_IT_RE.test(sSnip);
          console.log(`[watcher] recovered ${sFrom} from Spam (${sLeadByThread ? 'thread' : 'lead'} match, kind=${sKind}) — processed inline`);
          if (sKind === 'reply' || sKind === 'referral') {
            if (sLead) { sLead.stage = 'REPLIED'; sLead.repliedAt = new Date().toISOString(); state.save(); }
            found.replies.push({ inbox: inbox.addr, from: sFrom, subject: sEnv.subject || '', snippet: sSnip.slice(0, 300) });
            queue.push({
              id: `${inbox.addr}:spam-${uid}`, inbox: inbox.addr, from: sFrom.toLowerCase(), subject: sEnv.subject || '',
              snippet: sSnip, date: sEnv.date || new Date().toISOString(),
              threadId: sRefs[0] || sEnv.messageId || null,
              category: sKind === 'referral' ? 'referral' : (sIsSendIt ? 'sendit' : 'other'),
              isSendIt: sIsSendIt, leadEmail: sFrom.toLowerCase(), knownLead: true,
              lead: sLead ? { first: sLead.first, company: sLead.company, city: sLead.city, title: sLead.title } : null,
            });
            await alert(`📬 REPLY (recovered from Spam) from ${sLead ? sLead.first + ' ' + (sLead.company || '') : sFrom}${sIsSendIt ? ' — "SEND IT" 🎯' : ''}\nSubject: ${sEnv.subject || ''}\nSnippet: ${sSnip.slice(0, 300)}`);
          } else if (sKind === 'optout') {
            suppressLead(sFrom.toLowerCase(), 'optout');
            found.optouts++;
            await alert(`🚫 OPTOUT (recovered from Spam) from ${sFrom} — suppressed. Subject: ${(sEnv.subject || '').slice(0, 80)}`);
          } else if (sKind === 'legal') {
            suppressLead(sFrom.toLowerCase(), 'legal');
            found.legals++;
            await alert(`⚖️ LEGAL/ANGER (recovered from Spam) from ${sFrom} — suppressed, NO reply.`);
          } else if (sKind === 'bounce' && sLead) {
            found.bounces.push({ from: inbox.addr, victim: sFrom, subject: (sEnv.subject || '').slice(0, 80) });
            suppressLead(sFrom, 'bounce');
            const dbB = state.load();
            dbB.bounces[state.todayKey()] = dbB.bounces[state.todayKey()] || { total: 0 };
            dbB.bounces[state.todayKey()].total = (dbB.bounces[state.todayKey()].total || 0) + 1;
            state.save();
            await alert(`💥 BOUNCE (${inbox.addr}, from Spam): ${sFrom} — suppressed. Day bounce count: ${dbB.bounces[state.todayKey()].total}`);
          }
          // ooo → nothing
          try { await client.messageMove(String(uid), 'INBOX', { uid: true }); } catch { /* cosmetic only */ }
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true }).catch(() => {});
        }
      } finally { spamLock.release(); }
    } catch (e) { console.log('[watcher] spam sweep failed:', e.message); }

    const lock = await client.getMailboxLock('INBOX');
    try {
      const processedUids = [];
      const junkUids = []; // non-lead mail → moved to Spam folder so the inbox stays clean
      for await (const msg of client.fetch({ seen: false, since }, { envelope: true, source: true })) {
        let source = '';
        try { source = msg.source ? msg.source.toString('utf8') : ''; } catch { source = ''; }
        const env = msg.envelope || {};
        const from = ((env.from || [])[0] || {}).address || '';
        const subject = env.subject || '';
        const ourAddrs = config.inboxes.map((i) => i.addr.toLowerCase());
        const isOurOwn = ourAddrs.includes(from.toLowerCase());
        if (isOurOwn) { processedUids.push(msg.uid); continue; }

        const kind = classify({ from, subject, source });
        const leadEmail = from.toLowerCase();
        // lead by address, or by thread (client replying from a different account still
        // references our original message-id → still a reply, still ours to handle)
        const envRefs = [env.inReplyTo, ...(env.references || [])].filter(Boolean);
        const leadByThread = Object.values(db0.leads).find((l) => l.threadId && envRefs.includes(l.threadId)) || null;
        const lead = leadsByEmail.get(leadEmail) || leadByThread;
        const db = state.load();

        // Bounce NDRs arrive FROM mailer-daemon (never a lead) — handle BEFORE the spam wall.
        if (kind === 'bounce') {
          const victim = extractRecipient(source + ' ' + subject) || '';
          const dbHere = state.load();
          const victimIsLead = !!dbHere.leads[victim];
          if (victimIsLead) {
            // REAL bounce: we sent to this lead. Count it, suppress, alert.
            found.bounces.push({ from: inbox.addr, victim, subject: subject.slice(0, 80) });
            if (victim) suppressLead(victim, 'bounce');
            dbHere.bounces[state.todayKey()] = dbHere.bounces[state.todayKey()] || { total: 0 };
            dbHere.bounces[state.todayKey()].total = (dbHere.bounces[state.todayKey()].total || 0) + 1;
            const domain = victim.split('@')[1] || 'unknown';
            dbHere.bounces[state.todayKey()][domain] = (dbHere.bounces[state.todayKey()][domain] || 0) + 1;
            state.save();
            await alert(`💥 BOUNCE (${inbox.addr}): ${victim} — suppressed. Day bounce count: ${dbHere.bounces[state.todayKey()].total}`);
            processedUids.push(msg.uid);
          } else {
            // BACKSCATTER: NDR for an address we never emailed (spammers spoof our From).
            // Not our bounce — do not count, do not suppress; junk it.
            console.log(`[watcher] backscatter NDR ignored (${victim || 'unknown'}) — moved to Spam`);
            junkUids.push(msg.uid);
          }
          continue;
        }

        // SPAM WALL: unknown senders are almost always junk (the inboxes get hammered
        // with targeted "Johan, ..." spam). Replies only matter from KNOWN leads — never
        // queue, never alert, never send confirmations to non-leads.
        if (!lead) {
          console.log(`[watcher] non-lead mail from ${leadEmail} → Spam (${subject.slice(0, 60)})`);
          junkUids.push(msg.uid);
          continue;
        }

        if (kind === 'legal') {
          found.legals++;
          suppressLead(leadEmail, 'legal');
          await alert(`⚖️ LEGAL/ANGER from ${leadEmail} — suppressed, NO reply. Subject: ${subject.slice(0, 80)}`);
        } else if (kind === 'optout') {
          found.optouts++;
          suppressLead(leadEmail, 'optout');
          const civil = CIVIL_RE.test(String(subject + ' ' + source).slice(0, 800));
          if (civil) {
            try {
              await sender.sendMail(inbox, from, subject.replace(/^re:\s*/i, 'Re: '), 'Done — you won\'t hear from us again.\n\nJohan', { fromName: 'Johan', threadId: env.messageId || undefined });
            } catch (e) { console.error(`[watcher] optout confirm failed (${inbox.addr}):`, e.message); }
          }
          await alert(`🚫 OPTOUT from ${leadEmail} — suppressed${civil ? ' + confirmation sent' : ''}. Subject: ${subject.slice(0, 80)}`);
        } else if (kind === 'ooo') {
          found.ooos++; // not engagement — ignore, no alert
        } else if (kind === 'referral') {
          found.referrals++;
          queue.push({
            id: `${inbox.addr}:${msg.uid}`, inbox: inbox.addr, from: leadEmail, subject,
            snippet: snippetOf(source, 1200), date: env.date || new Date().toISOString(),
            threadId: env.messageId || null, category: 'referral', isSendIt: false,
            leadEmail, knownLead: true,
            lead: lead ? { first: lead.first, company: lead.company, city: lead.city, title: lead.title } : null,
          });
          await alert(`📬 REFERRAL from ${lead.first + ' ' + (lead.company || '')} — names another contact. Subject: ${subject.slice(0, 80)}`);
        } else {
          const snip = snippetOf(source, 1200);
          const isSendIt = SEND_IT_RE.test(snip);
          found.replies.push({ inbox: inbox.addr, from: leadEmail, subject, snippet: snip.slice(0, 300) });
          lead.stage = 'REPLIED'; lead.repliedAt = new Date().toISOString();
          queue.push({
            id: `${inbox.addr}:${msg.uid}`, inbox: inbox.addr, from: leadEmail, subject,
            snippet: snip, date: env.date || new Date().toISOString(),
            threadId: env.messageId || null, category: isSendIt ? 'sendit' : 'other', isSendIt,
            leadEmail, knownLead: true,
            lead: lead ? { first: lead.first, company: lead.company, city: lead.city, title: lead.title } : null,
          });
          state.save();
          await alert(`📬 REPLY from ${lead.first + ' ' + (lead.company || '')}${isSendIt ? ' — "SEND IT" 🎯' : ''}\nSubject: ${subject}\nSnippet: ${snip.slice(0, 300)}`);
        }
        processedUids.push(msg.uid);
      }
      // Junk moves AFTER the fetch loop (batch, same reason as the seen-flags).
      if (junkUids.length) {
        try {
          await client.messageMove(junkUids, 'Spam', { uid: true });
        } catch (e) {
          // no Spam folder / move refused → at least stop re-processing it
          await client.messageFlagsAdd(junkUids, ['\\Seen'], { uid: true }).catch(() => {});
        }
      }
      // Batch-mark seen AFTER the fetch loop — per-message flagsAdd mid-stream stalls imapflow.
      if (processedUids.length) {
        await client.messageFlagsAdd(processedUids, ['\\Seen'], { uid: true }).catch(() => {});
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
  const results = [];
  for (const inbox of config.inboxes) {
    results.push({ inbox: inbox.addr, ...(await pollInbox(inbox)) });
  }
  return results;
}

module.exports = { pollAll, classify, snippetOf };
