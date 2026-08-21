'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeEmail,
  splitEmail,
  validateSyntax,
  isRoleAccount,
  ROLE_ACCOUNTS
} = require('../src/validators.js');

test('normalizeEmail trims and lowercases', () => {
  assert.equal(normalizeEmail('  Alice@Example.COM  '), 'alice@example.com');
  assert.equal(normalizeEmail('\tBob.Smith@Foo.ORG\n'), 'bob.smith@foo.org');
  assert.equal(normalizeEmail(''), '');
  assert.equal(normalizeEmail(null), '');
  assert.equal(normalizeEmail(undefined), '');
  assert.equal(normalizeEmail(42), '');
});

test('splitEmail splits on the single @ separator', () => {
  assert.deepEqual(splitEmail('user@example.com'), {
    local: 'user',
    domain: 'example.com'
  });
  assert.deepEqual(splitEmail('a@b.c'), { local: 'a', domain: 'b.c' });
  assert.equal(splitEmail('no-at-sign.example.com'), null);
  assert.equal(splitEmail('two@@ats.example.com'), null);
  assert.equal(splitEmail('missing@domain@x.com'), null);
  assert.equal(splitEmail('@nodomain.example.com'), null);
  assert.equal(splitEmail('nolocal@'), null);
  assert.equal(splitEmail(''), null);
  assert.equal(splitEmail(null), null);
});

test('validateSyntax accepts common valid addresses', () => {
  const valid = [
    'user@example.com',
    'first.last@example.co.uk',
    'user+tag@example.com',
    'user_name@example-domain.com',
    "o'hara@example.com",
    'a@b.co',
    'x@x.io',
    'u!#$%&*=?^_`{|}~-ser@example.com',
    '123@456.com'
  ];
  for (const email of valid) {
    assert.deepEqual(
      validateSyntax(email),
      { valid: true },
      `expected valid: ${email}`
    );
  }
});

test('validateSyntax rejects structurally broken addresses', () => {
  const invalid = [
    ['', 'empty'],
    ['plainaddress', 'missing @'],
    ['user@@example.com', 'multiple @'],
    ['user@example@com', 'multiple @'],
    ['@example.com', 'empty local'],
    ['user@', 'empty domain'],
    ['user name@example.com', 'space'],
    ['user@exam ple.com', 'space in domain'],
    [' user@example.com', 'leading space'],
    ['user@example.com ', 'trailing space'],
    ['us\ter@example.com', 'tab']
  ];
  for (const [email, label] of invalid) {
    assert.equal(validateSyntax(email).valid, false, `expected invalid (${label}): ${JSON.stringify(email)}`);
    assert.equal(typeof validateSyntax(email).reason, 'string');
  }
});

test('validateSyntax rejects dot placement problems', () => {
  const invalid = [
    '.user@example.com',
    'user.@example.com',
    'us..er@example.com',
    'user@.example.com',
    'user@example.com.',
    'user@exam..ple.com',
    'user@example..com'
  ];
  for (const email of invalid) {
    assert.equal(validateSyntax(email).valid, false, `expected invalid: ${email}`);
  }
});

test('validateSyntax rejects invalid characters and labels', () => {
  const invalid = [
    'us er@example.com',
    'user@exam_ple.com',
    'user@-example.com',
    'user@example-.com',
    'user(name)@example.com',
    'user@exa!mple.com',
    'user@xn--.com'
  ];
  for (const email of invalid) {
    assert.equal(validateSyntax(email).valid, false, `expected invalid: ${email}`);
  }
});

test('validateSyntax rejects overlong addresses, local parts, domains, and labels', () => {
  const longLocal = `${'a'.repeat(65)}@example.com`;
  assert.equal(validateSyntax(longLocal).valid, false);

  const maxLocal = `${'a'.repeat(64)}@example.com`;
  assert.deepEqual(validateSyntax(maxLocal), { valid: true });

  const longLabel = `user@${'a'.repeat(64)}.com`;
  assert.equal(validateSyntax(longLabel).valid, false);

  const maxLabel = `user@${'a'.repeat(63)}.com`;
  assert.deepEqual(validateSyntax(maxLabel), { valid: true });

  const label = `${'a'.repeat(63)}.`;
  const longDomain = `user@${label.repeat(4)}com`;
  assert.ok(longDomain.length - 5 > 253);
  assert.equal(validateSyntax(longDomain).valid, false);

  const local = `${'a'.repeat(64)}@`;
  const overlong = `${local}${'b'.repeat(190)}.com`;
  assert.ok(overlong.length > 254);
  assert.equal(validateSyntax(overlong).valid, false);
});

test('validateSyntax rejects non-string input', () => {
  assert.equal(validateSyntax(null).valid, false);
  assert.equal(validateSyntax(undefined).valid, false);
  assert.equal(validateSyntax(42).valid, false);
});

test('isRoleAccount detects every role local-part from the spec', () => {
  const roles = [
    'info', 'sales', 'support', 'admin', 'contact', 'webmaster',
    'noreply', 'no-reply', 'postmaster', 'abuse', 'help', 'hello',
    'office', 'marketing', 'billing', 'team', 'hr', 'jobs',
    'careers', 'privacy', 'security'
  ];
  assert.equal(ROLE_ACCOUNTS.size, roles.length);
  for (const role of roles) {
    assert.equal(isRoleAccount(role), true, `expected role: ${role}`);
  }
});

test('isRoleAccount rejects non-role local-parts', () => {
  const nonRoles = [
    'alice',
    'bob.smith',
    'information',
    'sales-team',
    'support1',
    'admins',
    'no_reply',
    'myhelp',
    ''
  ];
  for (const local of nonRoles) {
    assert.equal(isRoleAccount(local), false, `expected non-role: ${local}`);
  }
});

test('isRoleAccount is case-insensitive and safe on non-strings', () => {
  assert.equal(isRoleAccount('INFO'), true);
  assert.equal(isRoleAccount('No-Reply'), true);
  assert.equal(isRoleAccount('POSTMASTER'), true);
  assert.equal(isRoleAccount(null), false);
  assert.equal(isRoleAccount(undefined), false);
  assert.equal(isRoleAccount(123), false);
});
