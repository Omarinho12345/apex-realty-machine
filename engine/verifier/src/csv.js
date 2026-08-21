'use strict';

// Minimal RFC 4180-style CSV parser: quoted cells, escaped quotes (""),
// embedded commas/newlines, CRLF or LF endings. Blank lines yield no row.
function parseCsvText(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  let lineHasContent = false;

  const source = String(text == null ? '' : text);

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];

    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      lineHasContent = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
      lineHasContent = true;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') {
        i += 1;
      }
      if (lineHasContent) {
        row.push(cell);
        rows.push(row);
      }
      row = [];
      cell = '';
      lineHasContent = false;
    } else {
      cell += ch;
      lineHasContent = true;
    }
  }

  if (lineHasContent || cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}

function findEmailColumn(headerRow) {
  if (!Array.isArray(headerRow)) {
    return -1;
  }
  for (let i = 0; i < headerRow.length; i += 1) {
    const cell = String(headerRow[i] == null ? '' : headerRow[i]).trim().toLowerCase();
    if (cell.includes('email')) {
      return i;
    }
  }
  return -1;
}

function extractEmails(csvText) {
  const rows = parseCsvText(csvText);
  const emails = [];
  const warnings = [];
  let skipped = 0;

  if (rows.length === 0) {
    return { emails, skipped, warnings };
  }

  const emailColumn = findEmailColumn(rows[0]);
  const hasHeader = emailColumn !== -1;
  const columnIndex = hasHeader ? emailColumn : 0;
  const startRow = hasHeader ? 1 : 0;

  const seen = new Set();

  for (let r = startRow; r < rows.length; r += 1) {
    const row = rows[r];
    const rowNumber = r + 1; // 1-based, as a human would count file lines
    const raw = columnIndex < row.length ? row[columnIndex] : '';
    const value = String(raw == null ? '' : raw).trim();

    if (value === '') {
      skipped += 1;
      warnings.push(`Row ${rowNumber} skipped: missing email value`);
      continue;
    }

    const key = value.toLowerCase();
    if (seen.has(key)) {
      warnings.push(`Row ${rowNumber} skipped: duplicate email "${value}"`);
      continue;
    }
    seen.add(key);
    emails.push(value);
  }

  return { emails, skipped, warnings };
}

function escapeCsvCell(value) {
  const text = String(value == null ? '' : value);
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

const CSV_COLUMNS = ['email', 'status', 'confidence', 'catch_all_domain', 'reason'];

function toCsv(results) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const result of results) {
    lines.push(CSV_COLUMNS.map((column) => escapeCsvCell(result[column])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

module.exports = {
  parseCsvText,
  findEmailColumn,
  extractEmails,
  escapeCsvCell,
  toCsv,
  CSV_COLUMNS,
};
