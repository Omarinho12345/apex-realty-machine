'use strict';

const dns = require('node:dns').promises;

// options.resolver may inject a dns.promises-compatible object (used by tests).
async function resolveMx(domain, options = {}) {
  const resolver = options.resolver || dns;

  let records;
  try {
    records = await resolver.resolveMx(domain);
  } catch (error) {
    const code = error && error.code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') {
      return { ok: false, mx: [], error: 'domain_not_found' };
    }
    return { ok: false, mx: [], error: `dns_error:${code || 'unknown'}` };
  }

  const mx = (Array.isArray(records) ? records : [])
    .map((record) => ({
      exchange: String((record && record.exchange) || '').replace(/\.+$/, ''),
      priority: Number(record && record.priority)
    }))
    .filter((record) => record.exchange !== '' && Number.isFinite(record.priority))
    .sort((a, b) => a.priority - b.priority);

  if (mx.length === 0) {
    return { ok: false, mx: [], error: 'domain_not_found' };
  }

  return { ok: true, mx };
}

module.exports = { resolveMx };
