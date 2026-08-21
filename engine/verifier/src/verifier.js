'use strict';

const os = require('node:os');

const MAX_CONCURRENCY = 20;
const TEMP_FAIL_CODES = new Set([450, 451, 452]);

const { normalizeEmail, splitEmail, validateSyntax, isRoleAccount } = require('./validators');
const { isDisposableDomain, isUnreliableSmtpDomain } = require('./disposable');
const { resolveMx: defaultResolveMx } = require('./dns');
const { verifyMailbox, probeCatchAll } = require('./smtp');
const { scoreAndStatus } = require('./scoring');

function getHeloDomain() {
  try {
    const h = os.hostname();
    if (typeof h === 'string' && h.trim() && /^[A-Za-z0-9.-]+$/.test(h.trim())) {
      return h.trim();
    }
  } catch (_) { /* ignore */ }
  return 'verify.local';
}

function withTimeout(promise, ms, label) {
  if (!ms || ms <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}_timeout`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Spaces out task starts so no two tasks begin closer than delayMs apart.
function makeStartScheduler(delayMs) {
  let chain = Promise.resolve();
  let nextStartAt = 0;
  return function scheduleStart() {
    const turn = chain.then(async () => {
      const wait = Math.max(0, nextStartAt - Date.now());
      if (wait > 0) await sleep(wait);
      nextStartAt = Date.now() + delayMs;
    });
    chain = turn.catch(() => {});
    return turn;
  };
}

async function verifyEmails(emails, options = {}) {
  const {
    concurrency = 5,
    timeoutMs = 8000,
    delayMs = 200,
    retryTempFail = true,
    socketFactory,
    resolveMx = defaultResolveMx,
    trustUnreliable = false, // when true, do NOT demote gmail/outlook etc. to unknown
    mailFromDomain = null // when set, probes use verify@<mailFromDomain> (owned domain → better acceptance)
  } = options;

  const limit = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(concurrency) || 1));
  const mxCache = new Map(); // domain -> Promise<resolveMx result>
  const catchAllCache = new Map(); // domain -> Promise<probeCatchAll result>
  const heloDomain = getHeloDomain();

  function getMx(domain) {
    let pending = mxCache.get(domain);
    if (!pending) {
      // Apply overall budget to DNS: timeoutMs + 2s grace so a hanging resolver
      // does not stall the whole run; infrastructure failure then becomes unknown.
      const dnsPromise = Promise.resolve().then(() => resolveMx(domain));
      pending = withTimeout(dnsPromise, timeoutMs + 2000, 'dns')
        .catch((error) => {
          const code = error && error.code ? error.code : null;
          // Preserve ENOTFOUND/ENODATA semantics for scoring
          if (code === 'ENOTFOUND' || code === 'ENODATA') {
            return { ok: false, mx: [], error: 'domain_not_found' };
          }
          if (error && error.message && error.message.includes('dns_timeout')) {
            return { ok: false, mx: [], error: 'dns_error:ETIMEOUT' };
          }
          return { ok: false, mx: [], error: `mx_lookup_failed: ${error.message}` };
        });
      mxCache.set(domain, pending);
    }
    return pending;
  }

  function getCatchAll(domain, mxHost, heloDomain, mailFrom) {
    let pending = catchAllCache.get(domain);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => probeCatchAll({ domain, mxHost, timeoutMs, heloDomain, mailFrom, socketFactory }))
        .catch((error) => ({ catchAll: null, code: null, response: '', reason: `catch_all_probe_failed: ${error.message}` }));
      catchAllCache.set(domain, pending);
    }
    return pending;
  }

  async function verifyOne(rawEmail) {
    const email = normalizeEmail(rawEmail);
    const base = { email, role: false, disposable: false, catch_all_domain: '' };

    const syntax = validateSyntax(email);
    if (!syntax.valid) {
      const scored = scoreAndStatus({
        syntaxValid: false,
        disposable: false,
        role: false,
        mxOk: false,
        mxError: null,
        smtpStatus: null,
        catchAll: null,
        responseCode: null
      });
      return { ...base, ...scored };
    }

    const { local, domain } = splitEmail(email);
    const role = isRoleAccount(local);
    const disposable = isDisposableDomain(domain);
    base.role = role;
    base.disposable = disposable;

    if (disposable) {
      const scored = scoreAndStatus({
        syntaxValid: true,
        disposable: true,
        role,
        mxOk: false,
        mxError: null,
        smtpStatus: null,
        catchAll: null,
        responseCode: null
      });
      return { ...base, ...scored };
    }

    const mxResult = await getMx(domain);
    if (!mxResult.ok || mxResult.mx.length === 0) {
      const scored = scoreAndStatus({
        syntaxValid: true,
        disposable: false,
        role,
        mxOk: false,
        mxError: mxResult.error || 'no_mx_records',
        smtpStatus: null,
        catchAll: null,
        responseCode: null
      });
      return { ...base, ...scored };
    }

    const mailFrom = `verify@${mailFromDomain || heloDomain}`;

    // Try MX hosts in priority order until we get a decisive valid/invalid,
    // or exhaust infrastructure failures. This handles single-host outages.
    let smtp = null;
    let smtpHostUsed = null;
    const maxMxToTry = Math.min(mxResult.mx.length, 3); // cap to avoid long runs
    for (let mxIdx = 0; mxIdx < maxMxToTry; mxIdx += 1) {
      const mxHost = mxResult.mx[mxIdx].exchange;
      let attempt = await withTimeout(
        verifyMailbox({ email, mxHost, timeoutMs, heloDomain, mailFrom, socketFactory }),
        timeoutMs + 1000,
        'smtp'
      ).catch(() => ({ status: 'unknown', code: null, response: '', reason: 'smtp_overall_timeout' }));

      // 450/451/452 (greylisting etc.): retry once after the polite delay on same host.
      if (retryTempFail && attempt.status === 'unknown' && TEMP_FAIL_CODES.has(attempt.code)) {
        await sleep(delayMs);
        attempt = await withTimeout(
          verifyMailbox({ email, mxHost, timeoutMs, heloDomain, mailFrom, socketFactory }),
          timeoutMs + 1000,
          'smtp'
        ).catch(() => ({ status: 'unknown', code: null, response: '', reason: 'smtp_overall_timeout' }));
      }

      smtp = attempt;
      smtpHostUsed = mxHost;

      // Decisive result → stop; infrastructure unknown → try next MX if any.
      if (smtp.status === 'valid' || smtp.status === 'invalid') break;
      const infraReasons = ['timeout', 'disconnected', 'connection_error', 'banner_rejected', 'helo_rejected', 'mail_from_rejected', 'smtp_overall_timeout'];
      const isInfra = infraReasons.some((r) => smtp.reason && smtp.reason.includes(r));
      if (!isInfra) break; // tempfail/unexpected → don't hammer next MX
      if (mxIdx < maxMxToTry - 1) {
        await sleep(Math.min(delayMs, 200)); // brief pause before next MX
      }
    }

    // Major providers (Gmail etc.) obscure mailbox existence and often reject
    // probes based on IP reputation. Demote their valid/invalid to unknown
    // unless the caller explicitly opts in via trustUnreliable=true.
    if (!trustUnreliable && isUnreliableSmtpDomain(domain) && smtp && (smtp.status === 'valid' || smtp.status === 'invalid')) {
      smtp = {
        status: 'unknown',
        code: smtp.code,
        response: smtp.response,
        reason: `smtp_unreliable_domain:${smtp.reason}`
      };
    }

    let catchAll = null;
    if (smtp && smtp.status === 'valid') {
      const probe = await getCatchAll(domain, smtpHostUsed, heloDomain, mailFrom);
      // Unreliable domains: even a catch-all probe acceptance is not trustworthy
      if (!trustUnreliable && isUnreliableSmtpDomain(domain) && probe.catchAll === true) {
        // Keep as risky? Actually we already demoted SMTP to unknown, so this
        // path won't run for unreliable domains. Guard for future changes.
        catchAll = null;
      } else {
        catchAll = probe.catchAll;
      }
    }

    let scored = scoreAndStatus({
      syntaxValid: true,
      disposable: false,
      role,
      mxOk: true,
      mxError: null,
      smtpStatus: smtp ? smtp.status : 'unknown',
      catchAll,
      responseCode: smtp ? smtp.code : null
    });

    // Preserve detailed unreliable reason instead of generic smtp_unknown,
    // and keep role flag in reason if present.
    if (smtp && smtp.reason && smtp.reason.startsWith('smtp_unreliable_domain')) {
      const baseReason = smtp.reason; // e.g. smtp_unreliable_domain:rcpt_rejected
      scored.reason = role ? `${baseReason}; role_account` : baseReason;
      // scoring already returned unknown/30, keep status/confidence but fix reason
      // For role accounts on unreliable domains, prefer role status if MX ok
      if (role && scored.status === 'unknown') {
        scored = { status: 'role', confidence: 35, reason: `${baseReason}; role_account` };
      }
    }

    return {
      ...base,
      ...scored,
      catch_all_domain: catchAll === true ? domain : ''
    };
  }

  const startedAt = Date.now();
  const scheduleStart = makeStartScheduler(delayMs);
  const results = new Array(emails.length);
  let nextIndex = 0;

  async function worker() {
    for (;;) {
      const i = nextIndex;
      nextIndex += 1;
      if (i >= emails.length) return;
      await scheduleStart();
      results[i] = await verifyOne(emails[i]);
    }
  }

  const workerCount = Math.min(limit, emails.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const summary = {
    total: results.length,
    valid: 0,
    invalid: 0,
    risky: 0,
    unknown: 0,
    disposable: 0,
    role: 0,
    elapsedMs: Date.now() - startedAt,
    checksPerSecond: 0
  };
  for (const result of results) {
    if (Object.prototype.hasOwnProperty.call(summary, result.status)) {
      summary[result.status] += 1;
    }
    // Role is a flag as well as a possible status: count role accounts even
    // when the final status is valid/risky/unknown.
    if (result.role === true && result.status !== 'role') {
      summary.role += 1;
    }
  }
  const elapsedSeconds = Math.max(summary.elapsedMs, 1) / 1000;
  summary.checksPerSecond = Math.round((summary.total / elapsedSeconds) * 100) / 100;

  return { results, summary };
}

module.exports = { verifyEmails };
