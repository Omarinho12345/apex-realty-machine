'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { verifyEmails } = require('../src/verifier');

// --- Fully mocked network layer (no real DNS or TCP) -------------------------

class FakeSocket extends EventEmitter {
  constructor(onCommand) {
    super();
    this.written = [];
    this.onCommand = onCommand;
  }

  write(data) {
    const text = String(data);
    this.written.push(text);
    setImmediate(() => {
      if (!this.onCommand) return;
      const reply = this.onCommand(text.replace(/\r\n$/, ''));
      if (typeof reply === 'string') {
        this.emit('data', Buffer.from(`${reply}\r\n`));
      }
    });
    return true;
  }

  end() {
    return this;
  }

  destroy() {
    return this;
  }

  setTimeout() {
    return this;
  }
}

// Builds a socketFactory compatible with src/smtp.js. onRcpt(address) decides
// the RCPT TO reply; probe addresses (catch-all) start with "probe-".
function makeSocketFactory({ onRcpt } = {}) {
  const factory = () => {
    const session = { rcptTos: [] };
    const socket = new FakeSocket((line) => {
      if (line.startsWith('EHLO') || line.startsWith('HELO')) {
        return '250 mx.test greets you';
      }
      if (line.startsWith('MAIL FROM')) {
        return '250 2.1.0 Sender OK';
      }
      if (line.startsWith('RCPT TO')) {
        const address = /<([^>]+)>/.exec(line)[1];
        session.rcptTos.push(address);
        if (typeof onRcpt === 'function') return onRcpt(address);
        return '250 2.1.5 Recipient OK';
      }
      return null; // QUIT and anything else: no scripted reply
    });
    setImmediate(() => socket.emit('data', Buffer.from('220 mx.test ESMTP ready\r\n')));
    factory.sessions.push(session);
    return socket;
  };
  factory.sessions = [];
  return factory;
}

// Builds a fake resolveMx; per-domain overrides may be passed in `overrides`.
function makeResolveMx(overrides = {}) {
  const calls = [];
  const resolveMx = async (domain) => {
    calls.push(domain);
    if (Object.prototype.hasOwnProperty.call(overrides, domain)) {
      return overrides[domain];
    }
    return { ok: true, mx: [{ exchange: 'mx.test', priority: 10 }] };
  };
  resolveMx.calls = calls;
  return resolveMx;
}

// Accepts real recipients, rejects catch-all probe addresses.
const acceptRealRejectProbes = (address) =>
  (address.split('@')[0].startsWith('probe-')
    ? '550 5.1.1 User unknown'
    : '250 2.1.5 Recipient OK');

const isProbeSession = (session) =>
  session.rcptTos.some((address) => address.split('@')[0].startsWith('probe-'));

// --- Caching -------------------------------------------------------------------

test('MX resolution is cached once per domain', async () => {
  const resolveMx = makeResolveMx();
  const socketFactory = makeSocketFactory({ onRcpt: acceptRealRejectProbes });

  await verifyEmails(
    ['a@example.com', 'b@example.com', 'c@example.com', 'd@other.test'],
    { concurrency: 4, delayMs: 0, timeoutMs: 500, socketFactory, resolveMx }
  );

  assert.deepEqual([...resolveMx.calls].sort(), ['example.com', 'other.test']);
});

test('catch-all probing is cached once per domain', async () => {
  const resolveMx = makeResolveMx();
  const socketFactory = makeSocketFactory({ onRcpt: acceptRealRejectProbes });

  const { results } = await verifyEmails(
    ['a@example.com', 'b@example.com', 'c@example.com'],
    { concurrency: 3, delayMs: 0, timeoutMs: 500, socketFactory, resolveMx }
  );

  const probeSessions = socketFactory.sessions.filter(isProbeSession);
  assert.equal(probeSessions.length, 1, 'exactly one catch-all probe for the shared domain');
  for (const result of results) {
    assert.equal(result.status, 'valid');
    assert.equal(result.catch_all_domain, '');
  }
});

// --- Temporary failure retry ---------------------------------------------------

test('450/451/452 temporary SMTP failure retries exactly once after the delay', async () => {
  for (const code of [450, 451, 452]) {
    const attempts = new Map();
    const socketFactory = makeSocketFactory({
      onRcpt: (address) => {
        if (address.split('@')[0].startsWith('probe-')) return '550 5.1.1 User unknown';
        const attempt = (attempts.get(address) || 0) + 1;
        attempts.set(address, attempt);
        return attempt === 1
          ? `${code} 4.7.1 Greylisting in effect`
          : '250 2.1.5 Recipient OK';
      }
    });
    const delayMs = 100;
    const startedAt = Date.now();
    const { results } = await verifyEmails(['user@example.com'], {
      concurrency: 1,
      delayMs,
      timeoutMs: 1000,
      socketFactory,
      resolveMx: makeResolveMx()
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(attempts.get('user@example.com'), 2, `code ${code}: exactly one retry`);
    assert.equal(results[0].status, 'valid', `code ${code}: retry succeeded`);
    assert.ok(
      elapsedMs >= delayMs - 20,
      `code ${code}: retry waited for the delay (elapsed ${elapsedMs}ms)`
    );
  }
});

test('persistent 451 tempfail is not retried more than once', async () => {
  const attempts = new Map();
  const socketFactory = makeSocketFactory({
    onRcpt: (address) => {
      const attempt = (attempts.get(address) || 0) + 1;
      attempts.set(address, attempt);
      return '451 4.7.1 Try again later';
    }
  });

  const { results, summary } = await verifyEmails(['user@example.com'], {
    concurrency: 1,
    delayMs: 20,
    timeoutMs: 500,
    socketFactory,
    resolveMx: makeResolveMx()
  });

  assert.equal(attempts.get('user@example.com'), 2, 'initial attempt plus exactly one retry');
  assert.equal(results[0].status, 'unknown');
  assert.equal(summary.unknown, 1);
  // No catch-all probe for an address that never reached RCPT-accepted.
  assert.equal(socketFactory.sessions.filter(isProbeSession).length, 0);
});

// --- Ordering ------------------------------------------------------------------

test('input order is preserved under concurrency', async () => {
  const resolveMx = makeResolveMx({
    'nxdomain.test': { ok: false, mx: [], error: 'domain_not_found' }
  });
  const socketFactory = makeSocketFactory({ onRcpt: acceptRealRejectProbes });

  const input = [
    'Alice@Example.COM', // mixed case -> normalized
    'not-an-email', // invalid syntax, resolves immediately
    'bob@mailinator.com', // disposable short-circuit
    'carol@nxdomain.test', // MX failure
    'dave@example.com',
    'eve@other.test',
    'frank@example.com'
  ];

  const { results } = await verifyEmails(input, {
    concurrency: 5,
    delayMs: 0,
    timeoutMs: 500,
    socketFactory,
    resolveMx
  });

  assert.deepEqual(
    results.map((result) => result.email),
    ['alice@example.com', 'not-an-email', 'bob@mailinator.com', 'carol@nxdomain.test',
      'dave@example.com', 'eve@other.test', 'frank@example.com']
  );
});

// --- Summary -------------------------------------------------------------------

test('summary counts role accounts even when final status is valid', async () => {
  const socketFactory = makeSocketFactory({ onRcpt: acceptRealRejectProbes });

  const { results, summary } = await verifyEmails(
    ['info@example.com', 'alice@example.com'],
    { concurrency: 2, delayMs: 0, timeoutMs: 500, socketFactory, resolveMx: makeResolveMx() }
  );

  assert.equal(results[0].email, 'info@example.com');
  assert.equal(results[0].role, true);
  assert.equal(results[0].status, 'valid');
  assert.equal(summary.valid, 2);
  assert.equal(summary.role, 1, 'role flag counted even though status is valid');
});
