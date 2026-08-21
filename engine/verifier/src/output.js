'use strict';

const fs = require('fs/promises');
const { toCsv, CSV_COLUMNS } = require('./csv');

async function writeResults(results, outputPath, format) {
  let content;
  if (format === 'json') {
    const rows = results.map((result) => {
      const row = {};
      for (const column of CSV_COLUMNS) {
        row[column] = result[column];
      }
      return row;
    });
    content = `${JSON.stringify(rows, null, 2)}\n`;
  } else if (format === 'csv') {
    content = toCsv(results);
  } else {
    throw new Error(`Unsupported output format: ${format}`);
  }

  await fs.writeFile(outputPath, content, 'utf8');
}

function printSummary(summary, out = console) {
  const elapsedSeconds = (summary.elapsedMs / 1000).toFixed(2);
  const lines = [
    'Verification summary',
    `  Total:       ${summary.total}`,
    `  Valid:       ${summary.valid}`,
    `  Invalid:     ${summary.invalid}`,
    `  Risky:       ${summary.risky}`,
    `  Unknown:     ${summary.unknown}`,
    `  Disposable:  ${summary.disposable}`,
    `  Role:        ${summary.role}`,
    `  Elapsed:     ${elapsedSeconds}s`,
    `  Checks/sec:  ${summary.checksPerSecond.toFixed(2)}`,
  ];
  const text = lines.join('\n');
  if (out && typeof out.log === 'function') out.log(text);
  else console.log(text);
  return text;
}

module.exports = { writeResults, printSummary };
