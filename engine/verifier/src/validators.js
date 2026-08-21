'use strict';

const MAX_EMAIL_LENGTH = 254;
const MAX_LOCAL_LENGTH = 64;
const MAX_DOMAIN_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;

const ROLE_ACCOUNTS = new Set([
  'info',
  'sales',
  'support',
  'admin',
  'contact',
  'webmaster',
  'noreply',
  'no-reply',
  'postmaster',
  'abuse',
  'help',
  'hello',
  'office',
  'marketing',
  'billing',
  'team',
  'hr',
  'jobs',
  'careers',
  'privacy',
  'security'
]);

const LOCAL_ATOM_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/;
const LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

function normalizeEmail(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim().toLowerCase();
}

function splitEmail(email) {
  if (typeof email !== 'string' || email.length === 0) {
    return null;
  }
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@') || at === email.length - 1) {
    return null;
  }
  return { local: email.slice(0, at), domain: email.slice(at + 1) };
}

function isValidLocalPart(local) {
  if (local.length === 0 || local.length > MAX_LOCAL_LENGTH) {
    return false;
  }
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return false;
  }
  return local.split('.').every((atom) => LOCAL_ATOM_RE.test(atom));
}

function isValidDomain(domain) {
  if (domain.length === 0 || domain.length > MAX_DOMAIN_LENGTH) {
    return false;
  }
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return false;
  }
  return domain
    .split('.')
    .every((label) => label.length <= MAX_LABEL_LENGTH && LABEL_RE.test(label));
}

function validateSyntax(email) {
  if (typeof email !== 'string' || email.length === 0) {
    return { valid: false, reason: 'empty email address' };
  }
  if (/\s/.test(email)) {
    return { valid: false, reason: 'email contains whitespace' };
  }
  if (email.length > MAX_EMAIL_LENGTH) {
    return { valid: false, reason: 'email exceeds 254 characters' };
  }
  const parts = splitEmail(email);
  if (!parts) {
    if (email.indexOf('@') === -1) {
      return { valid: false, reason: 'missing @ separator' };
    }
    return {
      valid: false,
      reason: 'empty local part or domain, or multiple @ separators'
    };
  }
  if (!isValidLocalPart(parts.local)) {
    if (parts.local.length > MAX_LOCAL_LENGTH) {
      return { valid: false, reason: 'local part exceeds 64 characters' };
    }
    return {
      valid: false,
      reason: 'invalid local part (bad characters, leading/trailing/consecutive dots)'
    };
  }
  if (!isValidDomain(parts.domain)) {
    return {
      valid: false,
      reason: 'invalid domain (bad characters, leading/trailing/consecutive dots, overlong label)'
    };
  }
  return { valid: true };
}

function isRoleAccount(localPart) {
  if (typeof localPart !== 'string') {
    return false;
  }
  return ROLE_ACCOUNTS.has(localPart.toLowerCase());
}

module.exports = {
  normalizeEmail,
  splitEmail,
  validateSyntax,
  isRoleAccount,
  ROLE_ACCOUNTS
};
