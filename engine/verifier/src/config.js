'use strict';

const DEFAULTS = {
  input: '',
  output: 'verified.csv',
  format: 'csv',
  concurrency: 5,
  timeoutMs: 8000,
  delayMs: 200,
  maxUnknownRatio: 0.25,
  trustUnreliable: false,
  help: false
};

const FORMATS = new Set(['csv', 'json']);

function fail(message) {
  throw new Error(message);
}

function takeValue(argv, i, flag) {
  const value = argv[i + 1];
  if (value === undefined) fail(`Missing value for ${flag}`);
  return value;
}

function parsePositiveInt(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) fail(`${flag} must be a positive integer, got "${value}"`);
  return n;
}

function parseTimeoutSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) fail(`--timeout must be a positive number of seconds, got "${value}"`);
  return Math.round(n * 1000);
}

function parseNonNegativeInt(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) fail(`${flag} must be a non-negative integer, got "${value}"`);
  return n;
}

// Accepts a percent ("25") or a decimal ratio ("0.25"); returns a 0..1 ratio.
function parseMaxUnknown(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) fail(`--max-unknown must be a non-negative number, got "${value}"`);
  const ratio = n > 1 ? n / 100 : n;
  if (ratio > 1) fail(`--max-unknown must be between 0 and 100 (percent) or 0 and 1 (ratio), got "${value}"`);
  return ratio;
}

function parseArgs(argv) {
  const args = { ...DEFAULTS };
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-o':
        args.output = takeValue(argv, i, '-o');
        i += 1;
        break;
      case '--format': {
        const value = takeValue(argv, i, '--format').toLowerCase();
        if (!FORMATS.has(value)) fail(`--format must be csv or json, got "${value}"`);
        args.format = value;
        i += 1;
        break;
      }
      case '--concurrency':
        args.concurrency = parsePositiveInt(takeValue(argv, i, '--concurrency'), '--concurrency');
        i += 1;
        break;
      case '--timeout':
        args.timeoutMs = parseTimeoutSeconds(takeValue(argv, i, '--timeout'));
        i += 1;
        break;
      case '--delay':
        args.delayMs = parseNonNegativeInt(takeValue(argv, i, '--delay'), '--delay');
        i += 1;
        break;
      case '--max-unknown':
        args.maxUnknownRatio = parseMaxUnknown(takeValue(argv, i, '--max-unknown'));
        i += 1;
        break;
      case '--trust-unreliable':
        args.trustUnreliable = true;
        break;
      case '--no-trust-unreliable':
        args.trustUnreliable = false;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (arg.startsWith('-')) fail(`Unknown option: ${arg}`);
        positionals.push(arg);
    }
  }

  if (positionals.length > 1) fail(`Unexpected extra arguments: ${positionals.slice(1).join(' ')}`);
  args.input = positionals[0] || '';
  return args;
}

module.exports = { parseArgs, DEFAULTS };
