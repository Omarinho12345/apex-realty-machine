// lib/templates.js — the 4-email sequence + brief-delivery + follow-up, verbatim from
// the ApexRealtyScouts playbook (plain text, no links in emails 1-4, reply CTA).
// Merge fields: {{First Name}} {{Company Name}} {{City}} {{Teaser List Price}}
// {{Teaser ARV}} {{Teaser Deviation}} {{Teaser Rehab}} {{Sender First Name}}

function fill(text, vars) {
  return text.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, k) => {
    const v = vars[k.trim()];
    return v === undefined || v === null ? '' : String(v);
  });
}

const EMAIL_1 = {
  subject: '{{City}} — 3/1 at {{Teaser Deviation}} under ARV',
  body: `Hi {{First Name}},

Our system flagged a property in {{City}} this week: listed at {{Teaser List Price}}, comps put ARV at {{Teaser ARV}} — about {{Teaser Deviation}} under market, with a {{Teaser Rehab}} rehab path.

We run every active listing in {{City}} through an AI underwriting pipeline and send buyers like {{Company Name}} a decision-ready brief: ARV, comp table, rehab estimate, and a written deal thesis.

Want the full brief on this one? Reply "send it" — it's free, and there's no call and no card involved. Everything runs over email.

{{Sender First Name}}
ApexRealtyScouts`,
};

const EMAIL_2 = {
  subject: 'Re: {{City}} — 3/1 at {{Teaser Deviation}} under ARV',
  body: `Hi {{First Name}},

Another one just cleared our filter in {{City}} — different zip, similar spread between list price and ARV.

Happy to send both briefs over. Just reply "send it".

{{Sender First Name}}`,
};

const EMAIL_3 = {
  subject: 'Re: {{City}} — 3/1 at {{Teaser Deviation}} under ARV',
  body: `Hi {{First Name}},

Two verbatim replies from buyers we sent briefs to last month:

"I would love to work with you. Send us anything you get."
— cash buyer, 400-unit 2026 acquisition target

"Send the next one to my cell, WhatsApp, and Telegram."
— family office, $100K–$5M per deal

If {{Company Name}} is acquiring in {{City}} this year, the first brief is free. Reply "send it" and it's in your inbox within 24h.

{{Sender First Name}}`,
};

const EMAIL_4 = {
  subject: 'Re: {{City}} — 3/1 at {{Teaser Deviation}} under ARV',
  body: `Hi {{First Name}},

Last note from me. We cap the number of buyers we serve per market so briefs stay useful — I'll release your {{City}} spot and won't follow up again.

If deal flow ever becomes the bottleneck, you know where to find me.

{{Sender First Name}}`,
};

const BRIEF_DELIVERY = {
  subject: 'Re: {{City}} — 3/1 at {{Teaser Deviation}} under ARV',
  body: `Hi {{First Name}},

Brief attached — the {{City}} property from my first email, plus the comp table so your team can check the math against your own underwriting.

If the numbers hold up and you want this flow continuously:
Starter is $199/mo for weekly {{City}} briefs. Self-serve link below, cancel any month, keep every brief. No onboarding call — you're already onboarded.

→ apexrealtyscouts.com/checkout/starter

Either way, would love to hear if your team's ARV lands near ours.

{{Sender First Name}}`,
};

const BRIEF_FOLLOWUP = {
  subject: 'Re: {{City}} — 3/1 at {{Teaser Deviation}} under ARV',
  body: `Hi {{First Name}},

Curious — did our ARV on that {{City}} property hold up against your underwriting? If it was close, weekly briefs are $199/mo, self-serve:
apexrealtyscouts.com/checkout/starter

If it was off, tell me where — that feedback tunes the model for your market.

{{Sender First Name}}`,
};

const SEQUENCE = [EMAIL_1, EMAIL_2, EMAIL_3, EMAIL_4];
const DAYS = [0, 3, 7, 12]; // day offsets for each email

module.exports = { fill, EMAIL_1, EMAIL_2, EMAIL_3, EMAIL_4, BRIEF_DELIVERY, BRIEF_FOLLOWUP, SEQUENCE, DAYS };
