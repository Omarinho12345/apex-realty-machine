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
// Returns { byEmail: Map<email, result>, summary }
async function verifyBatch(emails, opts = {}) {
  const { results, summary } = await verifyEmails(emails, {
    concurrency: opts.concurrency || 5,
    delayMs: opts.delayMs != null ? opts.delayMs : 150,
    mailFromDomain: MAIL_FROM_DOMAIN,
  });
  const byEmail = new Map(results.map((r) => [r.email, r]));
  return { byEmail, summary };
}

// Single-email convenience (compat; imports should use verifyBatch).
async function verify(email) {
  const key = String(email || '').trim().toLowerCase();
  const { byEmail } = await verifyBatch([key]);
  return verdict(byEmail.get(key));
}

module.exports = { verify, verifyBatch, verdict, MAIL_FROM_DOMAIN };
