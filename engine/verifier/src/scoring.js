'use strict';

function isDomainMissingError(mxError) {
  const code =
    typeof mxError === 'string' ? mxError : mxError && mxError.code;
  return (
    code === 'ENOTFOUND' ||
    code === 'ENODATA' ||
    code === 'domain_not_found' ||
    code === 'no_mx_records'
  );
}

function scoreAndStatus({
  syntaxValid,
  disposable,
  role,
  mxOk,
  mxError,
  smtpStatus,
  catchAll,
  responseCode
}) {
  if (syntaxValid === false) {
    return { status: 'invalid', confidence: 0, reason: 'invalid_syntax' };
  }

  if (disposable === true) {
    return { status: 'disposable', confidence: 5, reason: 'disposable_domain' };
  }

  if (mxOk === false) {
    if (isDomainMissingError(mxError)) {
      return {
        status: 'invalid',
        confidence: 10,
        reason: 'no_mx_records_or_domain_not_found'
      };
    }
    // DNS infrastructure failures must not be guessed as invalid.
    return {
      status: 'unknown',
      confidence: 20,
      reason: 'mx_lookup_failed_infrastructure'
    };
  }

  if (smtpStatus === 'invalid') {
    const reason =
      responseCode != null
        ? `smtp_rejected (code ${responseCode})`
        : 'smtp_rejected';
    return { status: 'invalid', confidence: 5, reason };
  }

  // Unreliable provider demotion: caller (verifier) will have already converted
  // valid/invalid on these domains to unknown with a descriptive reason. This
  // branch handles any direct callers that pass through smtp_unreliable.
  if (typeof smtpStatus === 'string' && smtpStatus.startsWith('unreliable')) {
    return { status: 'unknown', confidence: 30, reason: smtpStatus };
  }

  if (smtpStatus === 'valid') {
    if (catchAll === true) {
      return {
        status: 'risky',
        confidence: 50,
        reason: 'smtp_accepted; catch_all_domain'
      };
    }
    if (role === true) {
      return {
        status: 'valid',
        confidence: 95,
        reason: 'smtp_accepted; role_account'
      };
    }
    return { status: 'valid', confidence: 95, reason: 'smtp_accepted' };
  }

  // MX ok but SMTP unknown (or not attempted).
  if (role === true) {
    return {
      status: 'role',
      confidence: 35,
      reason: 'smtp_unknown; role_account'
    };
  }
  return { status: 'unknown', confidence: 30, reason: 'smtp_unknown' };
}

module.exports = { scoreAndStatus };
