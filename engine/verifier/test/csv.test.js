'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseCsvText,
  findEmailColumn,
  extractEmails,
  escapeCsvCell,
  toCsv,
} = require('../src/csv');

test('parseCsvText parses simple rows', () => {
  assert.deepEqual(parseCsvText('a,b,c\n1,2,3\n'), [['a', 'b', 'c'], ['1', '2', '3']]);
});

test('parseCsvText handles quoted cells containing commas', () => {
  assert.deepEqual(parseCsvText('"a,b",c\n'), [['a,b', 'c']]);
});

test('parseCsvText handles escaped double quotes', () => {
  assert.deepEqual(parseCsvText('"say ""hi""",x\n'), [['say "hi"', 'x']]);
});

test('parseCsvText handles quoted newlines inside cells', () => {
  assert.deepEqual(parseCsvText('"line1\nline2",b\n'), [['line1\nline2', 'b']]);
});

test('parseCsvText handles CRLF and LF endings identically', () => {
  const lf = parseCsvText('a,b\nc,d\n');
  const crlf = parseCsvText('a,b\r\nc,d\r\n');
  assert.deepEqual(lf, [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(crlf, lf);
});

test('parseCsvText skips empty rows', () => {
  assert.deepEqual(parseCsvText('a,b\n\n\nc,d\n'), [['a', 'b'], ['c', 'd']]);
});

test('parseCsvText handles file without trailing newline', () => {
  assert.deepEqual(parseCsvText('a,b\nc,d'), [['a', 'b'], ['c', 'd']]);
});

test('parseCsvText returns empty array for empty input', () => {
  assert.deepEqual(parseCsvText(''), []);
  assert.deepEqual(parseCsvText('\n\r\n'), []);
});

test('findEmailColumn finds email header case-insensitively', () => {
  assert.equal(findEmailColumn(['name', 'Email', 'age']), 1);
  assert.equal(findEmailColumn(['EMAIL_ADDRESS']), 0);
  assert.equal(findEmailColumn(['id', 'user email address']), 1);
});

test('findEmailColumn returns -1 when no email column exists', () => {
  assert.equal(findEmailColumn(['name', 'phone']), -1);
  assert.equal(findEmailColumn([]), -1);
});

test('extractEmails uses the header email column', () => {
  const csv = 'name,Email,note\nAlice,alice@example.com,vip\nBob,bob@example.com,"a,b"\n';
  const { emails, skipped, warnings } = extractEmails(csv);
  assert.deepEqual(emails, ['alice@example.com', 'bob@example.com']);
  assert.equal(skipped, 0);
  assert.deepEqual(warnings, []);
});

test('extractEmails treats headerless file as single-column', () => {
  const { emails, skipped } = extractEmails('alice@example.com\nbob@example.com\n');
  assert.deepEqual(emails, ['alice@example.com', 'bob@example.com']);
  assert.equal(skipped, 0);
});

test('extractEmails uses first column when header has no email column', () => {
  const { emails } = extractEmails('alice@example.com,Alice\nbob@example.com,Bob\n');
  assert.deepEqual(emails, ['alice@example.com', 'bob@example.com']);
});

test('extractEmails skips and counts broken or empty rows', () => {
  const csv = 'email,name\nalice@example.com,Alice\n,Bob\n\nbob@example.com,Bob\n';
  const { emails, skipped, warnings } = extractEmails(csv);
  assert.deepEqual(emails, ['alice@example.com', 'bob@example.com']);
  assert.equal(skipped, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Row 3/);
});

test('extractEmails skips rows missing the email column entirely', () => {
  const csv = 'name,email\nAlice,alice@example.com\n"only-one-cell"\n';
  const { emails, skipped } = extractEmails(csv);
  assert.deepEqual(emails, ['alice@example.com']);
  assert.equal(skipped, 1);
});

test('extractEmails dedupes preserving stable first-seen order', () => {
  const csv = 'a@example.com\nb@example.com\nA@example.com\n';
  const { emails, skipped, warnings } = extractEmails(csv);
  assert.deepEqual(emails, ['a@example.com', 'b@example.com']);
  assert.equal(skipped, 0);
  assert.equal(warnings.length, 1);
});

test('extractEmails handles empty input', () => {
  assert.deepEqual(extractEmails(''), { emails: [], skipped: 0, warnings: [] });
});

test('escapeCsvCell quotes cells with commas, quotes, and newlines', () => {
  assert.equal(escapeCsvCell('plain'), 'plain');
  assert.equal(escapeCsvCell('a,b'), '"a,b"');
  assert.equal(escapeCsvCell('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsvCell('line1\nline2'), '"line1\nline2"');
  assert.equal(escapeCsvCell(''), '');
  assert.equal(escapeCsvCell(null), '');
});

test('toCsv writes the exact header and escaped rows', () => {
  const results = [
    {
      email: 'alice@example.com',
      status: 'valid',
      confidence: 95,
      catch_all_domain: '',
      reason: 'smtp_valid',
      role: false,
      disposable: false,
    },
    {
      email: 'bob@example.com',
      status: 'invalid',
      confidence: 5,
      catch_all_domain: '',
      reason: 'mailbox rejected: "user unknown", retry later',
      role: false,
      disposable: false,
    },
  ];
  const csv = toCsv(results);
  const lines = csv.split('\n');
  assert.equal(lines[0], 'email,status,confidence,catch_all_domain,reason');
  assert.equal(lines[1], 'alice@example.com,valid,95,,smtp_valid');
  assert.equal(lines[2], 'bob@example.com,invalid,5,,"mailbox rejected: ""user unknown"", retry later"');
  assert.ok(csv.endsWith('\n'));
});

test('toCsv round-trips through parseCsvText', () => {
  const results = [
    {
      email: 'x@example.com',
      status: 'risky',
      confidence: 50,
      catch_all_domain: 'example.com',
      reason: 'catch_all, "quoted"\nmultiline',
    },
  ];
  const parsed = parseCsvText(toCsv(results));
  assert.deepEqual(parsed[0], ['email', 'status', 'confidence', 'catch_all_domain', 'reason']);
  assert.deepEqual(parsed[1], ['x@example.com', 'risky', '50', 'example.com', 'catch_all, "quoted"\nmultiline']);
});
