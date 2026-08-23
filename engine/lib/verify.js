// lib/verify.js — batch email verification via the vendored verifier
// (syntax + disposable blocklist + role detection + MX + SMTP probe + catch-all).
// Policy (handoff philosophy — "no verifier is 100%: free checks catch bulk,
// bounce-watch catches residue, 3% guardrail protects the domain"):
//   REJECT: invalid, disposable, role
//   ACCEPT: valid, risky, unknown   ← unknown is sendable; bounce-watch handles the residue.
// Probes use MAIL FROM verify@apexrealtyintel.com (owned domain, SPF/DKIM live) for better acceptance.
const path = require('path');
const { verifyEmails } = require(path.join(__dirname, '..', 'verifier', 'src', 'verifier.js'));

const MAIL_FROM_DOMAIN = 'apexrealtyintel.com';

// Policy mapping for a single verifier result → { ok, reason?, status?, confidence? }
function verdict(result) {
  if (!result) return { ok: false, reason: 'no-result' };
  if (result.status === 'invalid') return { ok: false, reason: 'invalid', status: result.status, confidence: result.confidence };
  if (result.status === 'disposable') return { ok: false, reason: 'disposable', status: result.status, confidence: result.confidence };
  if (result.status === 'role' || result.role === true) return { ok: false, reason: 'role', status: 'role', confidence: result.confidence };
  return { ok: true, status: result.status, confidence: result.confidence, reason: result.reason };
}

// Batch-verify a list of emails (concurrent SMTP probes, per-domain MX/catch-all caching).
// Uniform-rejection guard: if a domain 550/554-rejects BOTH a lead AND a random probe,
// the server blanket-rejects verification — downgrade those rejections to `unknown`
// (sendable; bounce-watch catches true residue) instead of killing live leads.
async function verifyBatch(emails, opts = {}) {
  const { results, summary } = await verifyEmails(emails, {
    concurrency: opts.concurrency || 5,
    delayMs: opts.delayMs != null ? opts.delayMs : 150,
    mailFromDomain: MAIL_FROM_DOMAIN,
  });
  // Group hard-SMTP rejections by domain
  const rejectedByDomain = new Map();
  for (const r of results) {
    const dom = String(r.email || '').split('@')[1];
    if (!dom) continue;
    const hardSmtp = r.status === 'invalid' && /smtp_rejected \(code 5(50|54)\)/.test(r.reason || '');
    if (hardSmtp) {
      if (!rejectedByDomain.has(dom)) rejectedByDomain.set(dom, []);
      rejectedByDomain.get(dom).push(r);
    }
  }
  // Probe each suspicious domain: a lead's hard 550 only STANDS as 'invalid'
  // if the same server ACCEPTS random fakes (discriminating server → its
  // rejection is truthful). Rejecting/timeout/inconclusive probes mean the
  // server blanket-rejects verification → downgrade to 'unknown'.
  let blanketDomains = 0;
  for (const [dom, rs] of rejectedByDomain) {
    const smtpMod = require(path.join(__dirname, '..', 'verifier', 'src', 'smtp.js'));
    let probeAcceptsFake = false;
    for (let attempt = 0; attempt < 3 && !probeAcceptsFake; attempt++) {
      const rnd = smtpMod.makeRandomLocalPart();
      const { results: pr } = await verifyEmails([`${rnd}@${dom}`], { concurrency: 1, delayMs: 100, mailFromDomain: MAIL_FROM_DOMAIN });
      const p = pr[0];
      if (!p || p.status !== 'invalid') probeAcceptsFake = true; // accepted or inconclusive
      await new Promise((res) => setTimeout(res, 200));
    }
    if (!probeAcceptsFake) {
      blanketDomains++;
      for (const r of rs) {
        r.status = 'unknown';
        r.confidence = Math.min(r.confidence ?? 30, 30);
        r.reason = `domain_blanket_reject (was ${r.reason})`;
      }
    }
  }
  const byEmail = new Map(results.map((r) => [r.email, r]));
  return { byEmail, summary, blanketDomains };
}

// Single-email convenience (compat; imports should use verifyBatch).
async function verify(email) {
  const key = String(email || '').trim().toLowerCase();
  const { byEmail } = await verifyBatch([key]);
  return verdict(byEmail.get(key));
}

module.exports = { verify, verifyBatch, verdict, MAIL_FROM_DOMAIN };
