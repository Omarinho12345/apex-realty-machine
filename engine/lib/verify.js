// lib/verify.js — free email verification: syntax + MX + blocklist. No paid services.
const dns = require('dns').promises;

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

// Common disposable / temp-mail domains (free check; extend as needed)
const DISPOSABLE = new Set([
  'mailinator.com','guerrillamail.com','sharklasers.com','grr.la','temp-mail.org','tempmail.com',
  '10minutemail.com','throwawaymail.com','yopmail.com','getnada.com','maildrop.cc','mohmal.com',
  'trashmail.com','mailnesia.com','dispostable.com','spam4.me','33mail.com','fakeinbox.com',
  'emailondeck.com','mailcatch.com','mintemail.com','tmail.ws','tmpmail.org','burnermail.io',
]);

const ROLE_PREFIXES = /^(info|sales|support|admin|office|contact|hello|mail|webmaster|noreply|no-reply|postmaster|abuse|team)@/i;

const MX_CACHE = new Map();

async function hasMx(domain) {
  if (MX_CACHE.has(domain)) return MX_CACHE.get(domain);
  try {
    const recs = await dns.resolveMx(domain);
    const ok = Array.isArray(recs) && recs.length > 0;
    MX_CACHE.set(domain, ok);
    return ok;
  } catch {
    MX_CACHE.set(domain, false);
    return false;
  }
}

// Returns { ok, reason? }
async function verify(email) {
  const e = (email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(e)) return { ok: false, reason: 'syntax' };
  const [, domain] = e.split('@');
  if (DISPOSABLE.has(domain)) return { ok: false, reason: 'disposable' };
  if (ROLE_PREFIXES.test(e.split('@')[0])) return { ok: false, reason: 'role' };
  if (!(await hasMx(domain))) return { ok: false, reason: 'no-mx' };
  return { ok: true };
}

module.exports = { verify, hasMx };
