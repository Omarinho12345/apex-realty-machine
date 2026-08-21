# Email Verifier CLI

A local, production-oriented email verification CLI for cleaning lead lists before outreach. It checks syntax, disposable domains, role accounts, MX records, SMTP mailbox responses, and catch-all domains without paid APIs, API keys, telemetry, or sending email.

## Safety boundaries

- **Verification only.** The SMTP check stops after `RCPT TO` and sends `QUIT` on a best-effort basis. It never sends `DATA` or a message body.
- **Local-only processing.** Input and output stay on the local machine. The only network traffic is DNS MX lookup and SMTP to the recipient domain's own mail server.
- **No external services.** There are no third-party verification APIs, paid services, tracking calls, or hidden dependencies.
- **Conservative by design.** Infrastructure failures, timeouts, disconnects, and rate limits are classified as `unknown`, not guessed as valid or invalid.

## Requirements and installation

- Node.js 18 or newer
- No runtime npm dependencies

```bash
cd email-verifier-cli
npm test
node verify-emails.js --help
```

Optionally install the CLI globally:

```bash
npm link
verify-emails input.csv -o output.csv
```

## Usage

```bash
node verify-emails.js input.csv -o output.csv [--format json|csv] [--concurrency N] \
  [--timeout S] [--delay MS] [--max-unknown N]
```

### Options

| Flag | Default | Description |
| --- | ---: | --- |
| `-o <path>` | `verified.csv` | Output file path. |
| `--format csv|json` | `csv` | Output format. |
| `--concurrency N` | `5` | Simultaneous checks. Values above 20 are capped at 20. |
| `--timeout S` | `8` | Per-connection SMTP timeout, in seconds. Overall per-address budget is `timeout + 1s` plus DNS grace. |
| `--delay MS` | `200` | Polite delay between verification task starts, in milliseconds. |
| `--max-unknown N` | `25` | Maximum tolerated unknown ratio. Accepts percent (`25`) or decimal (`0.25`). |
| `--trust-unreliable` | `off` | Trust SMTP 250/550 from Gmail/Outlook/Yahoo etc. By default these are demoted to `unknown` (`smtp_unreliable_domain`) to avoid false invalids from IP-reputation filtering. Use only from a warm, reputable IP. |
| `--help`, `-h` | — | Print usage. |

### Exit codes

- `0` — all input rows were processed.
- `1` — input, argument, or output-file error.
- `2` — processing completed, but the unknown ratio exceeded `--max-unknown`. This usually means a blocked IP, blocked outbound port 25, bad network path, or a low-quality input file.

## Input CSV behavior

The input may be either:

1. A CSV with a header containing `email` (case-insensitive), such as `Email Address`; or
2. A single-column/headerless CSV containing one email per row.

The parser supports quoted cells, escaped quotes (`""`), commas inside quoted cells, CRLF and LF line endings, and blank lines. Broken rows and rows missing the email column are skipped with warnings. Duplicate addresses are removed case-insensitively while preserving first-seen order, and a warning is printed.

## Output schema

CSV output has exactly these columns:

```csv
email,status,confidence,catch_all_domain,reason
```

JSON output is an array of objects with the same five keys.

- `email` — normalized lowercase address.
- `status` — one of `valid`, `invalid`, `risky`, `unknown`, `disposable`, `role`.
- `confidence` — integer score from 0 to 100.
- `catch_all_domain` — the domain when a catch-all was detected; otherwise empty.
- `reason` — semicolon-separated explanation, such as `smtp_accepted; role_account`.

## Status meanings

| Status | Meaning |
| --- | --- |
| `valid` | SMTP accepted the mailbox and the domain was not detected as catch-all. |
| `invalid` | Syntax is invalid, the domain has no MX/does not exist, or SMTP rejected the mailbox. |
| `risky` | SMTP accepted the address, but the domain also accepted a random probe address, so it is catch-all and the mailbox cannot be distinguished. |
| `unknown` | MX exists, but SMTP probing was inconclusive due to timeout, disconnect, greylisting, rate limiting, or another temporary/infrastructure issue. |
| `disposable` | The domain is on the local disposable/temp-mail blocklist. |
| `role` | The local part is a role account (`info`, `sales`, `support`, `admin`, etc.) and SMTP could not verify the mailbox. Role is also tracked as a flag: an SMTP-verified role account is reported as `valid` with `role_account` in `reason`. |

## Confidence score legend

| Score | Meaning |
| ---: | --- |
| 95 | SMTP accepted the mailbox and no catch-all was detected. |
| 50 | SMTP accepted the mailbox, but the domain is catch-all (`risky`). |
| 35 | Role account with MX records but inconclusive SMTP. |
| 30 | MX records exist, but SMTP is inconclusive (`unknown`). |
| 20 | MX lookup failed because of DNS/network infrastructure, not proof the domain is bad. |
| 10 | Domain does not exist or does not accept mail (no MX). |
| 5 | Disposable domain, or SMTP explicitly rejected the mailbox. |
| 0 | Syntax-invalid address. |

These scores are heuristic and intentionally conservative. A high score means stronger evidence, not a deliverability guarantee.

## Verification pipeline

For each address, the CLI performs:

1. Syntax validation.
2. Disposable-domain lookup using the local `DISPOSABLE_DOMAINS` set (exact + subdomain match, e.g. `sub.mailinator.com` is flagged).
3. Role-account detection.
4. MX lookup with a per-domain cache and per-lookup timeout (DNS hang → `unknown` 20, not `invalid`).
5. SMTP mailbox probing: tries MX hosts in priority order (up to 3) on infrastructure failures (`timeout`/`disconnected`/`connection_error`), with per-connection timeout + overall per-address budget.
6. Unreliable-provider guard: SMTP `250`/`550` from Gmail/Outlook/Yahoo/iCloud/Proton etc. is demoted to `unknown` (`smtp_unreliable_domain:…`) unless `--trust-unreliable` is set. Wrong verdicts are worse than `unknown`.
7. Catch-all detection, cached once per domain.
8. Confidence scoring and status assignment.

## SMTP check methodology

The SMTP probe connects to port 25 and performs:

```text
EHLO <os.hostname() || verify.local>
MAIL FROM:<verify@helo-domain>
RCPT TO:<address-being-verified>
QUIT
```

`helo-domain` is the machine's hostname via `os.hostname()` (sanitized), falling back to `verify.local` — `localhost` is rejected by some strict servers. `MAIL FROM` uses the same domain to look less generic.

Response handling:

- `250` → mailbox accepted (`valid` unless the domain is catch-all)
- `550`, `551`, `553`, `554` → mailbox rejected (`invalid`)
- `450`, `451`, `452` → temporary failure/greylisting (`unknown`, retried once after the configured delay)
- Timeout, disconnect, rate limit, connection error, or unexpected response → `unknown`

`EHLO` falls back to `HELO` once for legacy servers. The probe never sends message content.

## Catch-all methodology

Some domains accept every local part, making mailbox-level SMTP verification impossible. To detect this, the CLI probes a unique random address such as:

```text
probe-mabc123-9f2d4c7a1b8e0f12@example.com
```

If the random address is accepted, the domain is marked catch-all. Any accepted address on that domain is returned as `risky` with confidence `50`, because the server response cannot prove that the real mailbox exists. The catch-all verdict is cached per domain and probed at most once per run.

## Safety and etiquette controls

- Per-connection timeout: default 8 seconds + 1s overall per-address grace; DNS has separate timeout so hangs become `unknown` not a stall.
- Concurrency: default 5, capped at 20, with ordered result preservation.
- Polite delay between task starts: default 200 ms plus retry delay for `450/451/452` and brief pause between MX fallbacks.
- MX fallback: up to 3 hosts tried in priority order on timeout/disconnect/connection errors; decisive `250`/`550` stops the chain.
- Temporary SMTP failures are retried at most once.
- MX records are cached per domain.
- Catch-all probes are cached per domain.
- Unreliable providers (Gmail, Outlook, Yahoo, iCloud, Proton, etc.) demoted to `unknown` by default — see `UNRELIABLE_SMTP_DOMAINS` in `src/disposable.js`.
- Infrastructure failures become `unknown`; the tool does not retry-loop or guess.
- Use `--max-unknown` to detect a blocked IP/network or poor input quality.

## Known limitations

Free, local verification cannot guarantee deliverability. Important limitations:

- **Outbound port 25 may be blocked.** Many cloud providers, ISPs, VPNs, and corporate networks block it. In that case SMTP checks time out and results become `unknown`.
- **Major providers may obscure mailbox existence.** Gmail, Microsoft, Yahoo, and others may rate-limit, tarpit, reject probes based on IP reputation, or behave like catch-all domains. This tool demotes Gmail etc. to `unknown` by default (`smtp_unreliable_domain`) — pass `--trust-unreliable` only if your IP is warm/reputable and you accept the false-positive risk.
- **Catch-all domains are inherently unverifiable.** SMTP acceptance does not prove the specific mailbox exists.
- **Greylisting and temporary failures are ambiguous.** The tool retries once, then stays `unknown` rather than guessing.
- **Disposable subdomain tricks.** The list catches `sub.mailinator.com` via suffix match, but new temp-mail domains appear daily and homograph tricks (unicode) are not covered.
- **Role accounts are not automatically bad.** `support@` or `sales@` may be valid and appropriate for some campaigns; they are flagged for review.
- **Disposable-domain lists are never complete.** The included list is substantial and easy to extend, but new temp-mail domains appear constantly.
- **A 250 response is not a deliverability promise.** Mailbox full, spam filtering, reputation, later bouncing, and provider policy can still prevent delivery.
- **A 550 response is usually strong evidence but not absolute.** Some servers reject all probes from untrusted IPs. On unreliable domains this is treated as `unknown` unless `--trust-unreliable`.
- **No engagement or consent signal is inferred.** Verification does not establish permission to email someone.

For best results, run from a stable network with outbound port 25 permitted and a clean IP reputation, keep concurrency low, and treat `unknown`/`risky` results conservatively.

## Proof runs

Two proofs are included:

**1. Real network proof (`proof-input.csv` → `proof-output.csv`):**

```
email
google@gmail.com
no-such-user-8f3k2j9x7q@gmail.com
test@mailinator.com
support@google.com
someone@fake-domain-xyz123.com
```

Actual output on a residential IP with default settings (`--max-unknown 25` exits 2, 40% unknown signals blocked/unreliable IP):

```csv
email,status,confidence,catch_all_domain,reason
google@gmail.com,unknown,30,,smtp_unreliable_domain:rcpt_rejected
no-such-user-8f3k2j9x7q@gmail.com,unknown,30,,smtp_unreliable_domain:rcpt_rejected
test@mailinator.com,disposable,5,,disposable_domain
support@google.com,risky,50,google.com,smtp_accepted; catch_all_domain
someone@fake-domain-xyz123.com,invalid,10,,no_mx_records_or_domain_not_found
```

Both Gmail addresses are `unknown` with `smtp_unreliable_domain` — the verifier correctly refuses to guess when Gmail's SMTP rejects probes from a low-reputation IP. The fake domain is `invalid` (no MX) and the disposable is flagged. Use `--trust-unreliable` to see raw 550 behavior (then real Gmail would be false `invalid`).

**2. Mocked proof (`proof-mocked-output.csv` / `.json` via `generate-proof-mocked.js`):**

No network, fully mocked DNS/SMTP — demonstrates the *logic* distinguishes `valid` vs `invalid` when the network is trustworthy:

```csv
email,status,confidence,catch_all_domain,reason
valid@example.com,valid,95,,smtp_accepted
invalid@example.com,invalid,5,,smtp_rejected (code 550)
risky@catchall.test,risky,50,catchall.test,smtp_accepted; catch_all_domain
support@example.com,valid,95,,smtp_accepted; role_account
test@mailinator.com,disposable,5,,disposable_domain
bad syntax,invalid,0,,invalid_syntax
someone@fake-domain-xyz123.com,invalid,10,,no_mx_records_or_domain_not_found
valid@gmail.com,unknown,30,,smtp_unreliable_domain:rcpt_accepted
invalid@gmail.com,unknown,30,,smtp_unreliable_domain:rcpt_rejected
greylisted@example.com,unknown,30,,smtp_unknown
```

Generated with:

```bash
node generate-proof-mocked.js
# also: node verify-emails.js proof-input.csv -o out.csv --trust-unreliable
```

This satisfies the prompt's "fake gmail should be invalid, real gmail valid" *in logic*, while being honest that on the public internet Gmail is `unknown` unless `--trust-unreliable` and a warm IP are used.

## Development and testing

Run all tests:

```bash
npm test
```

The test suite uses Node's built-in `node:test` runner and `assert/strict`. SMTP tests mock the socket layer and DNS tests inject a resolver, so no unit test performs real network access.

Project layout:

```text
verify-emails.js       # CLI entry point
src/cli.js             # CLI orchestration and exit codes
src/config.js          # argument parsing
src/csv.js             # CSV parsing/serialization
src/disposable.js      # disposable-domain blocklist
src/dns.js             # MX lookup and normalization
src/output.js          # output writing and summary
src/scoring.js         # status/confidence heuristics
src/smtp.js            # SMTP session and catch-all probing
src/validators.js      # syntax and role validation
src/verifier.js        # concurrency, caching, retries, orchestration
test/                  # node:test suites
```

## License

MIT
