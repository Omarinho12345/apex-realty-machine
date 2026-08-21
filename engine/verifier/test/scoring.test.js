'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { scoreAndStatus } = require('../src/scoring.js');

const base = {
  syntaxValid: true,
  disposable: false,
  role: false,
  mxOk: true,
  mxError: undefined,
  smtpStatus: null,
  catchAll: null,
  responseCode: null
};

function score(overrides) {
  return scoreAndStatus({ ...base, ...overrides });
}

test('invalid syntax => invalid, confidence 0', () => {
  assert.deepEqual(score({ syntaxValid: false }), {
    status: 'invalid',
    confidence: 0,
    reason: 'invalid_syntax'
  });
});

test('invalid syntax takes precedence over every other signal', () => {
  const result = score({
    syntaxValid: false,
    disposable: true,
    role: true,
    mxOk: false,
    mxError: 'ENOTFOUND',
    smtpStatus: 'invalid',
    responseCode: 550
  });
  assert.equal(result.status, 'invalid');
  assert.equal(result.confidence, 0);
});

test('disposable domain => disposable, confidence 5', () => {
  const result = score({ disposable: true });
  assert.equal(result.status, 'disposable');
  assert.equal(result.confidence, 5);
  assert.match(result.reason, /disposable/);
});

test('disposable check outranks role and smtp outcomes', () => {
  const result = score({
    disposable: true,
    role: true,
    smtpStatus: 'valid'
  });
  assert.equal(result.status, 'disposable');
  assert.equal(result.confidence, 5);
});

test('domain not found (ENOTFOUND) => invalid, confidence 10', () => {
  const result = score({ mxOk: false, mxError: 'ENOTFOUND' });
  assert.equal(result.status, 'invalid');
  assert.equal(result.confidence, 10);
});

test('no MX data (ENODATA) => invalid, confidence 10', () => {
  const result = score({ mxOk: false, mxError: 'ENODATA' });
  assert.equal(result.status, 'invalid');
  assert.equal(result.confidence, 10);
});

test('mxError may be an Error object with a code property', () => {
  const err = new Error('queryMx ENOTFOUND bad.example');
  err.code = 'ENOTFOUND';
  const result = score({ mxOk: false, mxError: err });
  assert.equal(result.status, 'invalid');
  assert.equal(result.confidence, 10);
});

test('MX infrastructure failure stays unknown, never guessed invalid', () => {
  for (const mxError of ['ETIMEDOUT', 'ESERVFAIL', 'ECONNREFUSED', 'EAI_AGAIN', undefined]) {
    const result = score({ mxOk: false, mxError });
    assert.equal(result.status, 'unknown', `expected unknown for ${mxError}`);
    assert.ok(result.confidence > 0);
    assert.match(result.reason, /mx/i);
  }
});

test('SMTP invalid => invalid, confidence 5, reason includes code', () => {
  const result = score({ smtpStatus: 'invalid', responseCode: 550 });
  assert.equal(result.status, 'invalid');
  assert.equal(result.confidence, 5);
  assert.match(result.reason, /550/);
});

test('SMTP invalid without response code still => invalid, confidence 5', () => {
  const result = score({ smtpStatus: 'invalid' });
  assert.equal(result.status, 'invalid');
  assert.equal(result.confidence, 5);
});

test('SMTP valid + catch-all => risky, confidence 50', () => {
  const result = score({ smtpStatus: 'valid', catchAll: true, responseCode: 250 });
  assert.equal(result.status, 'risky');
  assert.equal(result.confidence, 50);
  assert.match(result.reason, /catch_all/);
});

test('catch-all outranks role when SMTP accepted the mailbox', () => {
  const result = score({ smtpStatus: 'valid', catchAll: true, role: true });
  assert.equal(result.status, 'risky');
  assert.equal(result.confidence, 50);
});

test('SMTP valid + role => valid, confidence 95, reason mentions role_account', () => {
  const result = score({ smtpStatus: 'valid', role: true, catchAll: false });
  assert.equal(result.status, 'valid');
  assert.equal(result.confidence, 95);
  assert.match(result.reason, /role_account/);
});

test('SMTP valid otherwise => valid, confidence 95', () => {
  const result = score({ smtpStatus: 'valid', catchAll: false, responseCode: 250 });
  assert.equal(result.status, 'valid');
  assert.equal(result.confidence, 95);
  assert.doesNotMatch(result.reason, /role_account/);
});

test('SMTP valid with catchAll false vs null both => valid, confidence 95', () => {
  for (const catchAll of [false, null]) {
    const result = score({ smtpStatus: 'valid', catchAll });
    assert.equal(result.status, 'valid');
    assert.equal(result.confidence, 95);
  }
});

test('MX ok + SMTP unknown + role => role, confidence 35', () => {
  const result = score({ smtpStatus: 'unknown', role: true, responseCode: 451 });
  assert.equal(result.status, 'role');
  assert.equal(result.confidence, 35);
  assert.match(result.reason, /role_account/);
});

test('MX ok + SMTP unknown => unknown, confidence 30', () => {
  const result = score({ smtpStatus: 'unknown', responseCode: 450 });
  assert.equal(result.status, 'unknown');
  assert.equal(result.confidence, 30);
});

test('MX ok + SMTP not attempted (null) => unknown, confidence 30', () => {
  const result = score({ smtpStatus: null });
  assert.equal(result.status, 'unknown');
  assert.equal(result.confidence, 30);
});

test('MX ok + SMTP not attempted + role => role, confidence 35', () => {
  const result = score({ smtpStatus: null, role: true });
  assert.equal(result.status, 'role');
  assert.equal(result.confidence, 35);
});

test('every result is within the documented contract shape', () => {
  const scenarios = [
    { syntaxValid: false },
    { disposable: true },
    { mxOk: false, mxError: 'ENOTFOUND' },
    { mxOk: false, mxError: 'ETIMEDOUT' },
    { smtpStatus: 'invalid', responseCode: 550 },
    { smtpStatus: 'valid', catchAll: true },
    { smtpStatus: 'valid', role: true },
    { smtpStatus: 'valid' },
    { smtpStatus: 'unknown', role: true },
    { smtpStatus: 'unknown' }
  ];
  const statuses = new Set(['valid', 'invalid', 'risky', 'unknown', 'disposable', 'role']);
  for (const scenario of scenarios) {
    const result = score(scenario);
    assert.ok(statuses.has(result.status), `bad status: ${result.status}`);
    assert.ok(Number.isInteger(result.confidence));
    assert.ok(result.confidence >= 0 && result.confidence <= 100);
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0);
  }
});
