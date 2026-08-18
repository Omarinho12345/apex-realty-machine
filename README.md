# Apex Realty Machine

The complete ApexRealtyScouts automation stack — one private repo, private team only (Omar + Johan + Hermes).

```
scraper/    Zillow scraper (Electron app + puppeteer-extra stealth) — full-city listing capture
engine/     Cold-email engine (Titan SMTP, 4 inboxes, 25/inbox/day, Day 0/3/7/12 sequence,
            free verification, bounce watch, reply detection) — see engine/README.md
strategy/   The playbook + teaser logic + general strategy scripts
```

## The machine flow

1. **scraper/** pulls every active listing in a target city → normalized data (price, beds/baths/sqft, zestimate, $/sqft, year built, lot, type, DOM, URL)
2. **teaser logic** picks the flagged deal per city (biggest list-vs-zestimate gap) → `engine/teasers/<city>.json`
3. **engine/** imports leads (CSV) → free-verifies → sends Email 1 (Day 0) → Email 2 (3) → Email 3 (7) → Email 4 (12), 25/inbox/day, plain text, no links, in-thread
4. **bounce watch** auto-suppresses bad addresses; **reply detection** flags "send it" replies
5. Next phase: brief-building agent (Gamma/Kimi API) → brief PDF → checkout link

## Setup

- scraper: `cd scraper && npm install` (needs `chromium/` — puppeteer downloads Chrome for Testing)
- engine: `cd engine && cp .env.example .env && npm install` (fill Titan inboxes + app passwords)
- Domain: `apexrealtyintel.com` — Porkbun DNS, Titan mail, SPF/DKIM/DMARC ✅

## Status

- [x] Engine v1 built + dry-run verified
- [x] DMARC live
- [ ] Scraper v2: full-coverage + rich fields
- [ ] Teaser auto-generation
- [ ] Leads CSV import → live campaign
- [ ] Brief agent (phase 2)
