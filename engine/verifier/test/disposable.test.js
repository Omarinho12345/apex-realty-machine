'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DISPOSABLE_DOMAINS,
  isDisposableDomain
} = require('../src/disposable.js');

test('DISPOSABLE_DOMAINS contains at least 50 well-known domains', () => {
  assert.ok(
    DISPOSABLE_DOMAINS.size >= 50,
    `expected >= 50 domains, got ${DISPOSABLE_DOMAINS.size}`
  );
  assert.ok(DISPOSABLE_DOMAINS instanceof Set);
});

test('all entries are lowercase non-empty strings', () => {
  for (const domain of DISPOSABLE_DOMAINS) {
    assert.equal(typeof domain, 'string');
    assert.ok(domain.length > 0);
    assert.equal(domain, domain.toLowerCase(), `not lowercase: ${domain}`);
    assert.ok(domain.includes('.'), `not a domain: ${domain}`);
  }
});

test('isDisposableDomain detects well-known temp-mail providers', () => {
  const known = [
    'mailinator.com',
    'guerrillamail.com',
    'temp-mail.org',
    '10minutemail.com',
    'yopmail.com',
    'tempmail.com',
    'sharklasers.com',
    'getnada.com',
    'maildrop.cc',
    'fakeinbox.com',
    'trashmail.com',
    'throwawaymail.com'
  ];
  for (const domain of known) {
    assert.equal(isDisposableDomain(domain), true, `expected disposable: ${domain}`);
  }
});

test('isDisposableDomain normalizes case before lookup', () => {
  assert.equal(isDisposableDomain('MAILINATOR.COM'), true);
  assert.equal(isDisposableDomain('GuerrillaMail.Com'), true);
  assert.equal(isDisposableDomain('Temp-MAIL.org'), true);
});

test('isDisposableDomain rejects regular mailbox providers', () => {
  const legit = [
    'gmail.com',
    'outlook.com',
    'yahoo.com',
    'example.com',
    'proton.me',
    'icloud.com'
  ];
  for (const domain of legit) {
    assert.equal(isDisposableDomain(domain), false, `expected not disposable: ${domain}`);
  }
});

test('isDisposableDomain handles empty and non-string input safely', () => {
  assert.equal(isDisposableDomain(''), false);
  assert.equal(isDisposableDomain(null), false);
  assert.equal(isDisposableDomain(undefined), false);
  assert.equal(isDisposableDomain(42), false);
  assert.equal(isDisposableDomain('.'), false);
});

test('the exported Set is easy to extend', () => {
  assert.equal(isDisposableDomain('brand-new-temp.example'), false);
  DISPOSABLE_DOMAINS.add('brand-new-temp.example');
  assert.equal(isDisposableDomain('brand-new-temp.example'), true);
  DISPOSABLE_DOMAINS.delete('brand-new-temp.example');
  assert.equal(isDisposableDomain('brand-new-temp.example'), false);
});
