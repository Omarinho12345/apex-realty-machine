'use strict';

// Well-known disposable / temporary email providers.
// To extend, add lowercase domain strings to this Set.
const DISPOSABLE_DOMAINS = new Set([
  '10minutemail.com',
  '10minutemail.net',
  '20minutemail.com',
  'anonbox.net',
  'anonymbox.com',
  'binkmail.com',
  'bobmail.info',
  'bugmenot.com',
  'burnermail.io',
  'byom.de',
  'courriel.fr.nf',
  'cuvox.de',
  'dayrep.com',
  'dispostable.com',
  'dodgit.com',
  'dropmail.me',
  'einrot.com',
  'emailondeck.com',
  'fakeinbox.com',
  'fakemail.net',
  'fakemailgenerator.com',
  'getairmail.com',
  'getnada.com',
  'gishpuppy.com',
  'guerrillamail.biz',
  'guerrillamail.com',
  'guerrillamail.de',
  'guerrillamail.net',
  'guerrillamail.org',
  'harakirimail.com',
  'incognitomail.org',
  'jetable.org',
  'mailcatch.com',
  'maildrop.cc',
  'mailexpire.com',
  'mailinator.com',
  'mailinator.net',
  'mailnesia.com',
  'mailnull.com',
  'mintemail.com',
  'mohmal.com',
  'mytemp.email',
  'mytrashmail.com',
  'nwytg.net',
  'pokemail.net',
  'sharklasers.com',
  'spam4.me',
  'spambob.com',
  'spambog.com',
  'spambog.de',
  'spambox.us',
  'spamgourmet.com',
  'spamhole.com',
  'spaml.com',
  'temp-mail.org',
  'tempail.com',
  'tempmail.com',
  'tempmail.net',
  'tempmailaddress.com',
  'tempmailo.com',
  'tempmails.net',
  'throwawaymail.com',
  'trashmail.com',
  'trashmail.de',
  'trashmail.net',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net'
]);

// Known providers whose SMTP responses are not trustworthy for mailbox existence.
// Gmail, Outlook, Yahoo etc. rate-limit, tarpit, or reject probes from low-reputation
// IPs, or otherwise obscure whether a mailbox exists. Treating their 250/550 as
// unknown avoids false valid/invalid (wrong verdicts are worse than unknown).
const UNRELIABLE_SMTP_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'yahoo.co.uk',
  'yahoo.co.jp',
  'yahoo.fr',
  'yahoo.de',
  'aol.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'protonmail.com',
  'proton.me',
  'pm.me',
  'zoho.com',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'yandex.com',
  'yandex.ru',
  'hey.com'
]);

function isDisposableDomain(domain) {
  if (typeof domain !== 'string' || domain.length === 0) {
    return false;
  }
  const lower = domain.toLowerCase();
  if (DISPOSABLE_DOMAINS.has(lower)) return true;
  // Catch subdomains like sub.mailinator.com → disposable
  for (const d of DISPOSABLE_DOMAINS) {
    if (lower === d || lower.endsWith(`.${d}`)) return true;
  }
  return false;
}

function isUnreliableSmtpDomain(domain) {
  if (typeof domain !== 'string' || domain.length === 0) return false;
  return UNRELIABLE_SMTP_DOMAINS.has(domain.toLowerCase());
}

module.exports = {
  DISPOSABLE_DOMAINS,
  UNRELIABLE_SMTP_DOMAINS,
  isDisposableDomain,
  isUnreliableSmtpDomain
};
