'use strict';

const net = require('node:net');
const crypto = require('node:crypto');

const SMTP_PORT = 25;

function parseSmtpResponse(line) {
  const text = String(line == null ? '' : line).trim();
  const match = /^(\d{3})(?:[ -](.*))?$/.exec(text);
  if (!match) {
    return { code: null, message: text };
  }
  const code = Number(match[1]);
  let message = (match[2] || '').trim();
  let enhanced;
  const enhancedMatch = /^(\d+\.\d+\.\d+)(?:\s+(.*))?$/.exec(message);
  if (enhancedMatch) {
    enhanced = enhancedMatch[1];
    message = (enhancedMatch[2] || '').trim();
  }
  const parsed = { code, message };
  if (enhanced) {
    parsed.enhanced = enhanced;
  }
  return parsed;
}

function classifySmtpCode(code) {
  if (code === 250) return 'valid';
  if (code === 550 || code === 551 || code === 553 || code === 554) return 'invalid';
  return 'unknown';
}

function makeRandomLocalPart() {
  return `probe-${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}`;
}

// Parses the final line of a (possibly multiline) reply block; keeps full text.
function parseReplyBlock(raw) {
  const text = String(raw == null ? '' : raw);
  const lines = text.split('\n');
  const parsed = parseSmtpResponse(lines[lines.length - 1]);
  return { code: parsed.code, raw: text };
}

function runSession({ email, mxHost, timeoutMs, heloDomain, mailFrom, socketFactory }) {
  return new Promise((resolve) => {
    let socket;
    try {
      socket = typeof socketFactory === 'function'
        ? socketFactory({ host: mxHost, port: SMTP_PORT })
        : net.createConnection({ host: mxHost, port: SMTP_PORT });
    } catch (error) {
      resolve({
        status: 'unknown',
        code: null,
        response: '',
        reason: `connect_error:${(error && error.message) || 'unknown'}`
      });
      return;
    }

    let settled = false;
    let lastCode = null;
    let lastResponse = '';
    let buffer = '';
    let blockLines = [];
    const readyReplies = [];
    const waiters = [];

    const timer = setTimeout(() => fail('timeout'), timeoutMs);

    function finish(result, { graceful = false } = {}) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (typeof socket.removeAllListeners === 'function') socket.removeAllListeners(); } catch (_) { /* ignore */ }
      if (graceful && typeof socket.end === 'function') {
        // QUIT has been written; end() flushes the buffered bytes before FIN.
        // Destroy only once the peer closes (or after a short safeguard), so
        // the best-effort QUIT actually reaches the server instead of being
        // discarded by an immediate destroy().
        const forceDestroy = setTimeout(() => {
          try { if (typeof socket.destroy === 'function') socket.destroy(); } catch (_) { /* ignore */ }
        }, Math.min(1000, Math.max(100, timeoutMs)));
        if (typeof forceDestroy.unref === 'function') forceDestroy.unref();
        try {
          socket.on('error', () => {});
          socket.on('close', () => {
            clearTimeout(forceDestroy);
            try { if (typeof socket.destroy === 'function') socket.destroy(); } catch (_) { /* ignore */ }
          });
        } catch (_) { /* ignore */ }
        try { socket.end(); } catch (_) { /* ignore */ }
      } else {
        try {
          if (typeof socket.destroy === 'function') socket.destroy();
          else if (typeof socket.end === 'function') socket.end();
        } catch (_) { /* ignore */ }
      }
      resolve(result);
    }

    function fail(reason) {
      finish({ status: 'unknown', code: lastCode, response: lastResponse, reason });
    }

    function releaseWaiters() {
      while (waiters.length > 0) waiters.shift()(null);
    }

    function readReply() {
      if (readyReplies.length > 0) return Promise.resolve(readyReplies.shift());
      if (settled) return Promise.resolve(null);
      return new Promise((res) => waiters.push(res));
    }

    function writeLine(line) {
      try {
        socket.write(`${line}\r\n`);
        return true;
      } catch (_) {
        return false;
      }
    }

    socket.on('data', (chunk) => {
      if (settled) return;
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        blockLines.push(line);
        // A reply block ends on a "NNN " or bare "NNN" line; "NNN-" continues it.
        if (/^\d{3}( |$)/.test(line)) {
          const block = blockLines.join('\n');
          blockLines = [];
          if (waiters.length > 0) waiters.shift()(block);
          else readyReplies.push(block);
        }
      }
    });

    socket.on('error', (error) => {
      const code = error && error.code ? error.code : (error && error.message) || 'unknown';
      releaseWaiters();
      fail(`connection_error:${code}`);
    });

    socket.on('close', () => {
      if (!settled) {
        releaseWaiters();
        fail('disconnected');
      }
    });

    socket.on('timeout', () => {
      releaseWaiters();
      fail('timeout');
    });

    (async () => {
      const banner = await readReply();
      if (settled || banner === null) return;
      let reply = parseReplyBlock(banner);
      lastCode = reply.code;
      lastResponse = reply.raw;
      if (reply.code === null) return fail('unexpected_response');
      if (reply.code >= 400) return fail(`banner_rejected:${reply.code}`);

      writeLine(`EHLO ${heloDomain}`);
      reply = parseReplyBlock(await readReply());
      if (settled) return;
      lastCode = reply.code;
      lastResponse = reply.raw;
      if (reply.code === null || reply.code >= 400) {
        // Some legacy servers reject EHLO; retry the handshake once with HELO.
        writeLine(`HELO ${heloDomain}`);
        reply = parseReplyBlock(await readReply());
        if (settled) return;
        lastCode = reply.code;
        lastResponse = reply.raw;
        if (reply.code === null) return fail('unexpected_response');
        if (reply.code >= 400) return fail(`helo_rejected:${reply.code}`);
      }

      writeLine(`MAIL FROM:<${mailFrom}>`);
      reply = parseReplyBlock(await readReply());
      if (settled) return;
      lastCode = reply.code;
      lastResponse = reply.raw;
      if (reply.code === null) return fail('unexpected_response');
      if (reply.code >= 400) return fail(`mail_from_rejected:${reply.code}`);

      writeLine(`RCPT TO:<${email}>`);
      reply = parseReplyBlock(await readReply());
      if (settled) return;
      lastCode = reply.code;
      lastResponse = reply.raw;

      // Best-effort QUIT: never send mail, and never fail the probe over QUIT.
      // finish(..., { graceful: true }) ends the socket so the buffered QUIT
      // flushes before close instead of being discarded by destroy().
      writeLine('QUIT');

      const status = classifySmtpCode(reply.code);
      let reason;
      if (status === 'valid') reason = 'rcpt_accepted';
      else if (status === 'invalid') reason = 'rcpt_rejected';
      else if (reply.code === 450 || reply.code === 451 || reply.code === 452) reason = 'rcpt_tempfail';
      else reason = 'unexpected_response';

      finish({ status, code: reply.code, response: reply.raw, reason }, { graceful: true });
    })().catch(() => fail('internal_error'));
  });
}

async function verifyMailbox({
  email,
  mxHost,
  timeoutMs = 10000,
  heloDomain = 'localhost',
  mailFrom,
  socketFactory
} = {}) {
  if (!email || !mxHost) {
    return { status: 'unknown', code: null, response: '', reason: 'missing_argument' };
  }
  const from = mailFrom || `verifier@${heloDomain}`;
  return runSession({ email, mxHost, timeoutMs, heloDomain, mailFrom: from, socketFactory });
}

async function probeCatchAll({
  domain,
  mxHost,
  timeoutMs = 10000,
  heloDomain = 'localhost',
  mailFrom,
  socketFactory
} = {}) {
  if (!domain || !mxHost) {
    return { catchAll: null, code: null, response: '', reason: 'missing_argument' };
  }
  const email = `${makeRandomLocalPart()}@${domain}`;
  const result = await runSession({
    email,
    mxHost,
    timeoutMs,
    heloDomain,
    mailFrom: mailFrom || `verifier@${heloDomain}`,
    socketFactory
  });
  return {
    catchAll: result.status === 'valid' ? true : result.status === 'invalid' ? false : null,
    code: result.code,
    response: result.response,
    reason: result.reason
  };
}

module.exports = {
  parseSmtpResponse,
  classifySmtpCode,
  verifyMailbox,
  probeCatchAll,
  makeRandomLocalPart
};
