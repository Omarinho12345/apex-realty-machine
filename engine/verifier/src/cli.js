'use strict';

const fs = require('fs');

const { parseArgs } = require('./config');
const { extractEmails } = require('./csv');
const { verifyEmails } = require('./verifier');
const { writeResults, printSummary } = require('./output');

const USAGE = [
  'Usage: node verify-emails.js input.csv -o output.csv [options]',
  '',
  'Options:',
  '  -o <path>            Output file path (default: verified.csv)',
  '  --format csv|json    Output format (default: csv)',
  '  --concurrency N      Simultaneous checks, 1-20 (default: 5)',
  '  --timeout S          Per-connection SMTP timeout in seconds (default: 8)',
  '  --delay MS           Delay between check starts in milliseconds (default: 200)',
  '  --max-unknown N      Max tolerated unknown ratio, percent (25) or decimal (0.25) (default: 25)',
  '  --trust-unreliable   Trust SMTP 250/550 from Gmail/Outlook/Yahoo (default: off, demoted to unknown)',
  '  --help               Show this help',
  ''
].join('\n');

function defaultIo() {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    readFile: (path) => fs.promises.readFile(path, 'utf8')
  };
}

async function main(argv, io) {
  const out = io || defaultIo();
  const stdout = typeof out.stdout === 'function' ? out.stdout : () => {};
  const stderr = typeof out.stderr === 'function' ? out.stderr : () => {};
  const readFile = typeof out.readFile === 'function' ? out.readFile : defaultIo().readFile;

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    stderr(`Error: ${error.message}\n\n${USAGE}`);
    return 1;
  }

  if (args.help) {
    stdout(USAGE);
    return 0;
  }

  if (!args.input) {
    stderr(`Error: missing input file.\n\n${USAGE}`);
    return 1;
  }

  let csvText;
  try {
    csvText = await readFile(args.input);
  } catch (error) {
    stderr(`Error: cannot read input file "${args.input}": ${error.message}\n`);
    return 1;
  }

  // Strip a UTF-8 BOM so it does not leak into the first header/value.
  const text = csvText.replace(/^\uFEFF/, '');
  const { emails, warnings } = extractEmails(text);
  for (const warning of warnings) {
    stderr(`Warning: ${warning}\n`);
  }
  if (emails.length === 0) {
    stderr('Error: no email addresses found in input.\n');
    return 1;
  }

  stderr(`Verifying ${emails.length} address(es)...\n`);

  let results;
  let summary;
  try {
    ({ results, summary } = await verifyEmails(emails, {
      concurrency: args.concurrency,
      timeoutMs: args.timeoutMs,
      delayMs: args.delayMs,
      maxUnknownRatio: args.maxUnknownRatio,
      trustUnreliable: args.trustUnreliable
    }));
  } catch (error) {
    stderr(`Error: verification failed: ${error.message}\n`);
    return 1;
  }

  try {
    await writeResults(results, args.output, args.format);
  } catch (error) {
    stderr(`Error: cannot write output file "${args.output}": ${error.message}\n`);
    return 1;
  }

  stdout(`Results written to ${args.output}\n`);
  // Use stderr for summary so stdout stays clean for piping; also keep console.log fallback
  printSummary(summary, { log: (t) => stderr(`${t}\n`) });

  if (summary.total > 0 && summary.unknown / summary.total > args.maxUnknownRatio) {
    stderr(
      `Error: unknown ratio ${(summary.unknown / summary.total * 100).toFixed(1)}% exceeds ` +
      `--max-unknown ${(args.maxUnknownRatio * 100).toFixed(1)}% (possible blocked IP or bad input).\n`
    );
    return 2;
  }

  return 0;
}

module.exports = { main, USAGE };
