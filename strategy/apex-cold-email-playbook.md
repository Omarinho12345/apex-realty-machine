# ApexRealtyScouts — Faceless Cold Email Playbook (Mailmeteor)

## The strategy in one line
Don't sell the subscription in the cold email. **Show one real deal in the lead's city, ask for a one-word reply, deliver the free brief, and close via a checkout link in the delivery email.** Zero calls, by design — which is literally your positioning ("No call, no pitch, no card"), so lean into it.

## Why this converts
1. **Show, don't tell.** A cold email describing "AI valuation pipelines" is ignored. A cold email containing *actual numbers on a property in their metro* is underwriting — the exact thing they do all day.
2. **Reply-based CTA beats links.** "Reply 'send it'" is a 2-second micro-commitment, keeps email 1 link-free (better deliverability), and starts a real conversation thread that boosts your sender reputation.
3. **The free brief is the demo, the trial, and the trust-builder in one.** Your close isn't a pitch — it's "you've now seen the product; here's the checkout link."

---

## Prep: add 4 columns to your Apollo sheet
Mailmeteor merges any column. Before sending, pick **one real flagged deal per city** and fill these for every lead in that city:

| Column | Example |
|---|---|
| `Teaser List Price` | $95,000 |
| `Teaser ARV` | $144,000 |
| `Teaser Deviation` | 34% |
| `Teaser Rehab` | $18K cosmetic |

One deal per city covers hundreds of leads. This is 30 minutes of work that will roughly double replies vs. a generic email.

Also add a `Sender First Name` signature column if multiple inboxes send.

---

## Email 1 — The Opener (Day 0)

**Subject options (A/B test, all lowercase, no links, no "free"):**
- `{{City}} — 3/1 at {{Teaser Deviation}} under ARV`
- `flagged a property in {{City}}`
- `{{Company Name}} — undervalued asset in {{City}}`

**Body:**
```
Hi {{First Name}},

Our system flagged a property in {{City}} this week: listed at
{{Teaser List Price}}, comps put ARV at {{Teaser ARV}} — about
{{Teaser Deviation}} under market, with a {{Teaser Rehab}} rehab path.

We run every active listing in {{City}} through an AI underwriting
pipeline and send buyers like {{Company Name}} a decision-ready brief:
ARV, comp table, rehab estimate, and a written deal thesis.

Want the full brief on this one? Reply "send it" — it's free, and
there's no call and no card involved. Everything runs over email.

{{Sender First Name}}
ApexRealtyScouts
```

**Rules:** plain text, no images, no links, no attachments, under 100 words of pitch. The whole email should look like a note from an analyst, not a campaign.

---

## Email 2 — New Signal (Day 3, same thread)

```
Hi {{First Name}},

Another one just cleared our filter in {{City}} — different zip,
similar spread between list price and ARV.

Happy to send both briefs over. Just reply "send it".

{{Sender First Name}}
```

Short follow-ups in-thread outperform new threads. Two sentences max.

---

## Email 3 — Social Proof (Day 7, same thread)

```
Hi {{First Name}},

Two verbatim replies from buyers we sent briefs to last month:

"I would love to work with you. Send us anything you get."
— cash buyer, 400-unit 2026 acquisition target

"Send the next one to my cell, WhatsApp, and Telegram."
— family office, $100K–$5M per deal

If {{Company Name}} is acquiring in {{City}} this year, the first
brief is free. Reply "send it" and it's in your inbox within 24h.

{{Sender First Name}}
```

---

## Email 4 — The Breakup (Day 12, same thread)

```
Hi {{First Name}},

Last note from me. We cap the number of buyers we serve per market
so briefs stay useful — I'll release your {{City}} spot and won't
follow up again.

If deal flow ever becomes the bottleneck, you know where to find me.

{{Sender First Name}}
```

Breakup emails routinely get the highest reply rate of a sequence. The market-cap scarcity is credible because exclusivity genuinely matters for deal flow.

---

## The Close — Brief Delivery Email (manual reply, this is where money is made)

When someone replies "send it", respond **within a few hours** with the full brief attached as PDF:

```
Hi {{First Name}},

Brief attached — the {{City}} property from my first email, plus the
comp table so your team can check the math against your own
underwriting.

If the numbers hold up and you want this flow continuously:
Starter is $199/mo for weekly {{City}} briefs. Self-serve link below,
cancel any month, keep every brief. No onboarding call — you're
already onboarded.

→ apexrealtyscouts.com/checkout/starter

Either way, would love to hear if your team's ARV lands near ours.

{{Sender First Name}}
```

**Post-brief follow-up (3 days later, if no purchase):**
```
Hi {{First Name}},

Curious — did our ARV on that {{City}} property hold up against your
underwriting? If it was close, weekly briefs are $199/mo, self-serve:
apexrealtyscouts.com/checkout/starter

If it was off, tell me where — that feedback tunes the model for
your market.

{{Sender First Name}}
```

That last line is disarming, gets replies, and every reply is a live prospect.

---

## Deliverability checklist (this decides your conversion rate more than copy)

Apollo lists are notoriously dirty — this part is non-negotiable:

1. **Verify every email first** (NeverBounce, ZeroBounce, or MillionVerifier). A bounce rate above ~3% torches your domain. Delete catch-all/risky addresses for email 1.
2. **Send from a separate domain** (e.g., `apexrealtyscout.co` or `getapexbriefs.com`) on Google Workspace, forwarding to your main site. Never risk your primary domain on cold outreach.
3. **SPF, DKIM, DMARC** configured on that domain before the first send.
4. **Warm the inbox 2–3 weeks** before campaign start; then cap at **30–50 cold emails per inbox per day**. Need volume? Add inboxes, not volume per inbox.
5. **Plain text only.** No images, no HTML signatures, no tracking pixels on email 1 (open tracking hurts deliverability; measure replies instead — replies are the metric that matters anyway).
6. **Zero links in emails 1–4.** The reply CTA makes this possible — it's a deliverability superpower.
7. **Stagger sends** (Mailmeteor's autopilot/interval feature) so they don't fire in one burst.
8. **Compliance footer** on email 1: your physical business address in small text, and the breakup email doubles as your opt-out path. Adding "Reply 'no' and I won't follow up" to email 1 is safe and rarely used against you.
9. **Segment by title** if you want to go further: "Head of Acquisitions" can take a slightly more technical subject (`comp-verified — {{Teaser Deviation}} below median $/sqft in {{City}}`) than "Founder & CEO".

## Benchmarks to expect (verified B2B list, warmed domain)
- Reply rate on the sequence: **5–12%** (deal-teaser openers with reply CTAs sit at the top of that range)
- "Send it" → brief delivered → paid conversion: **10–25%** if the brief is genuinely strong, since they've already consumed the product
- Rough math: 1,000 verified leads → 60–100 brief requests → 10–20 Starter subscriptions

## The funnel, end to end (fully faceless)
```
Cold email (real deal teaser) → reply "send it" → brief PDF delivered
→ soft pitch + checkout link in delivery email → 3-day follow-up
→ self-serve subscription. Zero calls, zero meetings.
```
