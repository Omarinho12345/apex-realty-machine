# SPEC — Email Verification CLI Tool

## Source prompt
Build from `/mnt/agents/upload/email-verifier-prompt.md`.

## Non-negotiables
- Node.js 18+; use CommonJS for maximum compatibility.
- Single CLI entry point: `verify-emails.js`.
- Zero external APIs, zero paid services, zero API keys, zero telemetry.
- No email sending. SMTP probing stops after `RCPT TO` interpretation and sends `QUIT` when possible.
- Runtime dependency target: 0.
- Cross-platform: Windows, macOS, Linux. Avoid shell-specific behavior.

## Project layout
```text
email-verifier-cli/
├── verify-emails.js
├── package.json
├── README.md
├── SPEC.md
├── src/
│   ├── cli.js
│   ├── config.js
│   ├── csv.js
│   ├── disposable.js
│   ├── dns.js
│   ├── output.js
│   ├── scoring.js
│   ├── smtp.js
│   ├── validators.js
│   └── verifier.js
└── test/
    ├── csv.test.js
    ├── disposable.test.js
    ├── scoring.test.js
    ├── smtp.test.js
    └── validators.test.js
```

## Data contract
Normalized verification result object:
```js
{
  email: string,
  status: 'valid' | 'invalid' | 'risky' | 'unknown' | 'disposable' | 'role',
  confidence: number, // integer 0-100
  catch_all_domain: string, // domain if catch-all detected, else ''
  reason: string, // semicolon-separated human/machine-readable explanation
  role: boolean,
  disposable: boolean
}
```
CSV output columns exactly:
`email,status,confidence,catch_all_domain,reason`
JSON output: array of objects with those same five keys only.

## Module contracts

### `src/validators.js`
```js
function normalizeEmail(value) -> string
function splitEmail(email) -> { local, domain } | null
function validateSyntax(email) -> { valid: boolean, reason?: string }
function isRoleAccount(localPart) -> boolean
```
- Normalize with trim and lowercase.
- Syntax must reject empty local/domain, spaces, missing `@`, multiple `@`, consecutive dots, leading/trailing dots, overlong addresses, and invalid characters.
- Role list: info, sales, support, admin, contact, webmaster, noreply, no-reply, postmaster, abuse, help, hello, office, marketing, billing, team, hr, jobs, careers, privacy, security.

### `src/disposable.js`
```js
const DISPOSABLE_DOMAINS: Set<string>
function isDisposableDomain(domain) -> boolean
```
- Include at least 50 well-known disposable/temp-mail domains.
- Normalize domain lowercase before lookup.

### `src/csv.js`
```js
function parseCsvText(text) -> string[][]
function findEmailColumn(headerRow) -> number // -1 if none
function extractEmails(csvText) -> { emails: string[], skipped: number, warnings: string[] }
function escapeCsvCell(value) -> string
function toCsv(results) -> string
```
- Parse quoted CSV cells, escaped quotes (`""`), commas, CRLF/LF, and empty rows.
- If first row has a header containing `email` case-insensitively, use that column; otherwise treat file as single-column/no-header and use first column.
- Missing/broken rows are skipped and counted.
- Do not silently dedupe unless preserving a stable first-seen order.

### `src/dns.js`
```js
async function resolveMx(domain, options?) -> {
  ok: boolean,
  mx: Array<{ exchange: string, priority: number }>,
  error?: string
}
```
- Use `dns.promises.resolveMx`.
- Sort by priority ascending.
- Strip trailing dot from exchange.
- `ENOTFOUND`/`ENODATA` means `ok:false` and is treated as domain does not accept mail.
- Other DNS failures mean `ok:false` with retryable/infrastructure error text.

### `src/smtp.js`
```js
function parseSmtpResponse(line) -> { code: number|null, enhanced?: string, message: string }
function classifySmtpCode(code) -> 'valid' | 'invalid' | 'unknown'
async function verifyMailbox({
  email,
  mxHost,
  timeoutMs,
  heloDomain,
  mailFrom,
  socketFactory
}) -> { status: 'valid'|'invalid'|'unknown', code: number|null, response: string, reason: string }
async function probeCatchAll({
  domain,
  mxHost,
  timeoutMs,
  heloDomain,
  mailFrom,
  socketFactory
}) -> { catchAll: boolean|null, code: number|null, response: string, reason: string }
function makeRandomLocalPart() -> string
```
- Use `net.createConnection` by default; `socketFactory` must be injectable for unit tests.
- Connect to port 25.
- Timeout per connection.
- EHLO then MAIL FROM then RCPT TO then QUIT on a best-effort basis.
- 250 on RCPT TO => valid.
- 550/551/553/554 => invalid.
- 450/451/452 => unknown (caller may retry once).
- Connection errors, timeouts, disconnects, rate limits, and unexpected responses => unknown.
- Catch-all probe uses a unique random local part and caches verdict outside this module.

### `src/scoring.js`
```js
function scoreAndStatus({
  syntaxValid,
  disposable,
  role,
  mxOk,
  mxError,
  smtpStatus, // valid|invalid|unknown|null
  catchAll,   // true|false|null
  responseCode
}) -> { status, confidence, reason }
```
- Invalid syntax => `invalid`, confidence 0.
- Disposable => `disposable`, confidence 5.
- No MX / domain not found => `invalid`, confidence 10.
- SMTP invalid => `invalid`, confidence 5.
- SMTP valid + catch-all true => `risky`, confidence 50.
- SMTP valid + role => `valid`, confidence 95, reason includes `role_account`.
- SMTP valid otherwise => `valid`, confidence 95.
- MX ok but SMTP unknown and role => `role`, confidence 35.
- MX ok but SMTP unknown => `unknown`, confidence 30.
- Infrastructure uncertainty must remain `unknown`, not guessed.

### `src/verifier.js`
```js
async function verifyEmails(emails, options) -> {
  results: Result[],
  summary: {
    total: number,
    valid: number,
    invalid: number,
    risky: number,
    unknown: number,
    disposable: number,
    role: number,
    elapsedMs: number,
    checksPerSecond: number
  }
}
```
Required options:
```js
{
  concurrency = 5,
  timeoutMs = 8000,
  delayMs = 200,
  maxUnknownRatio = 0.25,
  retryTempFail = true,
  socketFactory,
  resolveMx
}
```
- Enforce max concurrency 20.
- Delay between task starts.
- Cache MX by domain.
- Cache catch-all verdict by domain and probe at most once per domain.
- For 450/451/452, retry once after `delayMs`.
- Maintain input order in final results.

### `src/config.js`
```js
function parseArgs(argv) -> {
  input: string,
  output: string,
  format: 'csv'|'json',
  concurrency: number,
  timeoutMs: number,
  delayMs: number,
  maxUnknownRatio: number,
  help: boolean
}
```
- CLI flags: `-o`, `--format`, `--concurrency`, `--timeout`, `--delay`, `--max-unknown`, `--help`.
- Timeout is seconds in CLI; converted to ms.
- `--max-unknown` accepts percent (`25`) or decimal (`0.25`); normalize to decimal ratio.

### `src/output.js`
```js
function writeResults(results, outputPath, format) -> Promise<void>
function printSummary(summary) -> void
```
- CSV/JSON file writing.
- Summary includes total, valid, invalid, risky, unknown, disposable, role, elapsed time, checks/sec.

### `src/cli.js`
```js
async function main(argv, io?) -> number
```
- Exit 0 all processed.
- Exit 1 input error / bad args.
- Exit 2 when unknown ratio exceeds `--max-unknown`.

## Test requirements
Use Node's built-in `node:test` and `assert/strict`.
- No real network in unit tests.
- Mock socket behavior for SMTP tests.
- Cover syntax, disposable, roles, MX response sorting/parsing, SMTP response interpretation, catch-all logic, and CSV edge cases.

## Quality requirements
- No placeholder functions, TODO stubs, or dead code.
- Comments only where behavior is non-obvious.
- Honest README limitations.
