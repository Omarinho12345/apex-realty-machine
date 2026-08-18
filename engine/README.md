# Apex Outreach Engine

Fully automatic cold-email engine for ApexRealtyScouts. **$0 stack**: Titan SMTP/IMAP, no paid services.

- **Sending:** 4 inboxes on `apexrealtyintel.com`, round-robin, 25/inbox/day cap
- **Sequence:** Email 1 (Day 0) → Email 2 (Day 3) → Email 3 (Day 7) → Email 4 (Day 12), same thread (In-Reply-To)
- **Ramp:** week 1 low volume → full 100/day by week 3; auto-steps back toward ~30/day if bounce rate > 3%
- **Free verification:** syntax + MX + disposable/role blocklist at import
- **Bounce watch:** IMAP NDR detection → auto-suppress address + per-domain counters
- **Reply detection:** "send it" replies → alert (Hermes/Telegram/Discord)
- **Teasers:** per-city flagged deals in `teasers/<city>.json`, merged into emails

## Setup

```bash
cp .env.example .env   # fill inboxes/passwords (from Titan app passwords)
npm install
```

## Usage

```bash
node index.js import-leads leads.csv   # import + verify (First Name, Company, Email, City, Title)
node index.js dry-run                  # preview today's sends (no SMTP)
node index.js send-due                 # run by cron every N minutes
node index.js watch                    # poll inboxes for replies/bounces (run by cron)
node index.js test-send you@email.com  # one test email from inbox 1
```

## Cron (Windows: Task Scheduler, or `node index.js` loops)

- `send-due` every 10 minutes, 8:00–18:00
- `watch` every 5 minutes

## Teaser file format (`teasers/dayton.json`)

```json
{ "listPrice": "$95,000", "arv": "$144,495", "deviation": "34%", "rehab": "$18K cosmetic" }
```

## Deliverability rules enforced in code

- Plain text only, no links in emails 1–4 (reply CTA)
- Staggered sends (3s–6min random), daily caps, adaptive pacing
- Bounce auto-suppression + 3% guardrail
- SPF/DKIM/DMARC on the domain (Porkbun) — DMARC TXT pending (Omar adds)
