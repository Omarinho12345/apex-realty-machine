'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveMx } = require('../src/dns');

function resolverReturning(records) {
  const calls = [];
  return {
    calls,
    async resolveMx(domain) {
      calls.push(domain);
      return records;
    }
  };
}

function resolverThrowing(code) {
  return {
    async resolveMx() {
      const error = new Error(`mock DNS failure ${code}`);
      error.code = code;
      throw error;
    }
  };
}

test('resolveMx sorts records by priority ascending', async () => {
  const resolver = resolverReturning([
    { exchange: 'mx3.example.com', priority: 30 },
    { exchange: 'mx1.example.com', priority: 10 },
    { exchange: 'mx2.example.com', priority: 20 }
  ]);
  const result = await resolveMx('example.com', { resolver });
  assert.equal(result.ok, true);
  assert.deepEqual(result.mx, [
    { exchange: 'mx1.example.com', priority: 10 },
    { exchange: 'mx2.example.com', priority: 20 },
    { exchange: 'mx3.example.com', priority: 30 }
  ]);
  assert.deepEqual(resolver.calls, ['example.com']);
});

test('resolveMx strips trailing dots from exchanges', async () => {
  const resolver = resolverReturning([
    { exchange: 'mx.example.com.', priority: 10 },
    { exchange: 'backup.example.net.', priority: 20 }
  ]);
  const result = await resolveMx('example.com', { resolver });
  assert.equal(result.ok, true);
  assert.deepEqual(result.mx.map((r) => r.exchange), ['mx.example.com', 'backup.example.net']);
});

test('resolveMx treats ENOTFOUND as domain does not accept mail', async () => {
  const result = await resolveMx('missing.invalid', { resolver: resolverThrowing('ENOTFOUND') });
  assert.equal(result.ok, false);
  assert.deepEqual(result.mx, []);
  assert.equal(result.error, 'domain_not_found');
});

test('resolveMx treats ENODATA as domain does not accept mail', async () => {
  const result = await resolveMx('nodata.example.com', { resolver: resolverThrowing('ENODATA') });
  assert.equal(result.ok, false);
  assert.deepEqual(result.mx, []);
  assert.equal(result.error, 'domain_not_found');
});

test('resolveMx reports other DNS failures as infrastructure errors', async () => {
  for (const code of ['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED']) {
    const result = await resolveMx('example.com', { resolver: resolverThrowing(code) });
    assert.equal(result.ok, false, code);
    assert.deepEqual(result.mx, []);
    assert.equal(result.error, `dns_error:${code}`);
  }
});

test('resolveMx treats an empty record list as no mail accepted', async () => {
  const result = await resolveMx('example.com', { resolver: resolverReturning([]) });
  assert.equal(result.ok, false);
  assert.deepEqual(result.mx, []);
  assert.equal(result.error, 'domain_not_found');
});

test('resolveMx filters out malformed records', async () => {
  const resolver = resolverReturning([
    { exchange: '', priority: 5 },
    { exchange: 'mx.example.com', priority: 10 }
  ]);
  const result = await resolveMx('example.com', { resolver });
  assert.equal(result.ok, true);
  assert.deepEqual(result.mx, [{ exchange: 'mx.example.com', priority: 10 }]);
});
