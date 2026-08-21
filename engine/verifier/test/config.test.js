'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseArgs, DEFAULTS } = require('../src/config');

test('applies documented defaults with only an input file', () => {
  const args = parseArgs(['input.csv']);
  assert.equal(args.input, 'input.csv');
  assert.equal(args.output, DEFAULTS.output);
  assert.equal(args.format, 'csv');
  assert.equal(args.concurrency, 5);
  assert.equal(args.timeoutMs, 8000);
  assert.equal(args.delayMs, 200);
  assert.equal(args.maxUnknownRatio, 0.25);
  assert.equal(args.help, false);
});

test('parses -o and --format json', () => {
  const args = parseArgs(['in.csv', '-o', 'out.json', '--format', 'json']);
  assert.equal(args.output, 'out.json');
  assert.equal(args.format, 'json');
});

test('rejects an unknown format', () => {
  assert.throws(() => parseArgs(['in.csv', '--format', 'xml']), /--format/);
});

test('converts --timeout seconds to milliseconds', () => {
  assert.equal(parseArgs(['in.csv', '--timeout', '12']).timeoutMs, 12000);
  assert.equal(parseArgs(['in.csv', '--timeout', '0.5']).timeoutMs, 500);
});

test('rejects non-positive timeout', () => {
  assert.throws(() => parseArgs(['in.csv', '--timeout', '0']), /--timeout/);
  assert.throws(() => parseArgs(['in.csv', '--timeout', 'abc']), /--timeout/);
});

test('parses --concurrency and --delay as integers', () => {
  const args = parseArgs(['in.csv', '--concurrency', '10', '--delay', '0']);
  assert.equal(args.concurrency, 10);
  assert.equal(args.delayMs, 0);
});

test('rejects invalid concurrency values', () => {
  assert.throws(() => parseArgs(['in.csv', '--concurrency', '0']), /--concurrency/);
  assert.throws(() => parseArgs(['in.csv', '--concurrency', '2.5']), /--concurrency/);
});

test('normalizes --max-unknown percent and decimal forms', () => {
  assert.equal(parseArgs(['in.csv', '--max-unknown', '25']).maxUnknownRatio, 0.25);
  assert.equal(parseArgs(['in.csv', '--max-unknown', '0.5']).maxUnknownRatio, 0.5);
  assert.equal(parseArgs(['in.csv', '--max-unknown', '100']).maxUnknownRatio, 1);
});

test('rejects out-of-range --max-unknown', () => {
  assert.throws(() => parseArgs(['in.csv', '--max-unknown', '101']), /--max-unknown/);
  assert.throws(() => parseArgs(['in.csv', '--max-unknown', '-1']), /--max-unknown/);
});

test('sets help flag for --help and -h', () => {
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['-h']).help, true);
});

test('rejects unknown options and missing values', () => {
  assert.throws(() => parseArgs(['in.csv', '--nope']), /Unknown option/);
  assert.throws(() => parseArgs(['in.csv', '-o']), /Missing value/);
});

test('rejects extra positional arguments', () => {
  assert.throws(() => parseArgs(['a.csv', 'b.csv']), /extra arguments/i);
});

test('leaves input empty when no positional is given', () => {
  assert.equal(parseArgs(['--delay', '50']).input, '');
});
