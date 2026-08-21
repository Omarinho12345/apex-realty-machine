'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  parseSmtpResponse,
  classifySmtpCode,
  verifyMailbox,
  probeCatchAll,
  makeRandomLocalPart
} = require('../src/smtp');

// --- Fully mocked socket (no real network) -----------------------------------

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.written = [];
    this.destroyed = false;
    this.ended = false;
    // Set by the factory: (commandLine, socket) => reply string | null.
    this.onCommand = null;
  }

  write(data) {
    const text = String(data);
    this.written.push(text);
    setImmediate(() => {
      if (this.destroyed || !this.onCommand) return;
      const reply = this.onCommand(text.replace(/\r\n$/, ''), this);
      if (typeof reply === 'string') {
        this.emit('data', Buffer.from(`${reply}\r\n`));
      }
    });
    return true;
  }

  end() {
    this.ended = true;
    return this;
  }

  destroy() {
    this.destroyed = true;
    return this;
  }

  setTimeout() {
    return this;
  }
}

// Builds a socketFactory serving a scripted SMTP session.
// banner: string reply, 'HANG' (never respond), or 'CLOSE' (immediate close).
// ehlo / mailFrom / rcptTo: reply strings, or null to stay silent.
// onCommand(line, socket) overrides the default command dispatch.
function scriptedSocketFactory(config = {}) {
  const {
    banner = '220 mx.example.com ESMTP ready',
    ehlo = '250-mx.example.com greets you\r\n250 HELP',
    mailFrom = '250 2.1.0 Sender OK',
    rcptTo = '250 2.1.5 Recipient OK',
    onCommand = null
  } = config;

  const calls = { host: null, port: null };

  const factory = ({ host, port }) => {
    calls.host = host;
    calls.port = port;
    const socket = new FakeSocket();
    setImmediate(() => {
      if (banner === 'HANG') return;
      if (banner === 'CLOSE') {
        socket.emit('close');
        return;
      }
      if (banner) socket.emit('data', Buffer.from(`${banner}\r\n`));
    });
    socket.onCommand = (line, sock) => {
      if (onCommand) return onCommand(line, sock);
      if (line.startsWith('EHLO') || line.startsWith('HELO')) return ehlo;
      if (line.startsWith('MAIL FROM')) return mailFrom;
      if (line.startsWith('RCPT TO')) return rcptTo;
      return null; // QUIT and anything else: no scripted reply
    };
    factory.sockets.push(socket);
    return socket;
  };
  factory.calls = calls;
  factory.sockets = [];
  return factory;
}

const BASE_OPTS = {
  email: 'user@example.com',
  mxHost: 'mx.example.com',
  timeoutMs: 200,
  heloDomain: 'test.local',
  mailFrom: 'probe@test.local'
};

// --- parseSmtpResponse --------------------------------------------------------

test('parseSmtpResponse parses simple reply', () => {
  assert.deepEqual(parseSmtpResponse('250 OK'), { code: 250, message: 'OK' });
});

test('parseSmtpResponse parses enhanced status code', () => {
  assert.deepEqual(parseSmtpResponse('550 5.1.1 User unknown'), {
    code: 550,
    enhanced: '5.1.1',
    message: 'User unknown'
  });
  assert.deepEqual(parseSmtpResponse('451 4.7.1 Greylisting in effect'), {
    code: 451,
    enhanced: '4.7.1',
    message: 'Greylisting in effect'
  });
});

test('parseSmtpResponse handles bare code and continuation lines', () => {
  assert.deepEqual(parseSmtpResponse('220'), { code: 220, message: '' });
  assert.deepEqual(parseSmtpResponse('250-SIZE 35882577'), {
    code: 250,
    message: 'SIZE 35882577'
  });
});

test('parseSmtpResponse returns null code for non-SMTP text', () => {
  assert.deepEqual(parseSmtpResponse('garbage line'), { code: null, message: 'garbage line' });
  assert.deepEqual(parseSmtpResponse(''), { code: null, message: '' });
  assert.deepEqual(parseSmtpResponse(null), { code: null, message: '' });
});

// --- classifySmtpCode ---------------------------------------------------------

test('classifySmtpCode maps 250 to valid', () => {
  assert.equal(classifySmtpCode(250), 'valid');
});

test('classifySmtpCode maps 550/551/553/554 to invalid', () => {
  for (const code of [550, 551, 553, 554]) {
    assert.equal(classifySmtpCode(code), 'invalid', `code ${code}`);
  }
});

test('classifySmtpCode maps tempfails and anything else to unknown', () => {
  for (const code of [450, 451, 452, 421, 200, 251, 252, 500, null, undefined]) {
    assert.equal(classifySmtpCode(code), 'unknown', `code ${code}`);
  }
});

// --- verifyMailbox ------------------------------------------------------------

test('verifyMailbox returns valid on 250 RCPT TO and sends full dialogue', async () => {
  const factory = scriptedSocketFactory();
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });

  assert.equal(result.status, 'valid');
  assert.equal(result.code, 250);
  assert.equal(result.reason, 'rcpt_accepted');
  assert.match(result.response, /Recipient OK/);

  assert.equal(factory.calls.host, 'mx.example.com');
  assert.equal(factory.calls.port, 25);
  const written = factory.sockets[0].written;
  assert.deepEqual(written, [
    'EHLO test.local\r\n',
    'MAIL FROM:<probe@test.local>\r\n',
    'RCPT TO:<user@example.com>\r\n',
    'QUIT\r\n'
  ]);
});

test('verifyMailbox returns invalid on 550/551/553/554 RCPT TO', async () => {
  for (const code of [550, 551, 553, 554]) {
    const factory = scriptedSocketFactory({ rcptTo: `${code} 5.1.1 No such user` });
    const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
    assert.equal(result.status, 'invalid', `code ${code}`);
    assert.equal(result.code, code);
    assert.equal(result.reason, 'rcpt_rejected');
    // Best-effort QUIT is still attempted.
    assert.ok(factory.sockets[0].written.includes('QUIT\r\n'));
  }
});

test('verifyMailbox returns unknown on 450/451/452 RCPT TO (tempfail)', async () => {
  for (const code of [450, 451, 452]) {
    const factory = scriptedSocketFactory({ rcptTo: `${code} 4.7.1 Try again later` });
    const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
    assert.equal(result.status, 'unknown', `code ${code}`);
    assert.equal(result.code, code);
    assert.equal(result.reason, 'rcpt_tempfail');
  }
});

test('verifyMailbox returns unknown on unexpected RCPT TO code', async () => {
  const factory = scriptedSocketFactory({ rcptTo: '252 2.1.5 Cannot verify but will accept' });
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'unknown');
  assert.equal(result.code, 252);
  assert.equal(result.reason, 'unexpected_response');
});

test('verifyMailbox returns unknown on timeout when server goes silent', async () => {
  const factory = scriptedSocketFactory({ rcptTo: null });
  const result = await verifyMailbox({ ...BASE_OPTS, timeoutMs: 60, socketFactory: factory });
  assert.equal(result.status, 'unknown');
  assert.equal(result.code, 250); // last successful step was MAIL FROM
  assert.equal(result.reason, 'timeout');
});

test('verifyMailbox returns unknown on timeout with no banner', async () => {
  const factory = scriptedSocketFactory({ banner: 'HANG' });
  const result = await verifyMailbox({ ...BASE_OPTS, timeoutMs: 60, socketFactory: factory });
  assert.equal(result.status, 'unknown');
  assert.equal(result.code, null);
  assert.equal(result.reason, 'timeout');
});

test('verifyMailbox returns unknown when the server disconnects mid-session', async () => {
  const factory = scriptedSocketFactory({
    onCommand(line, socket) {
      if (line.startsWith('EHLO')) {
        socket.emit('close');
        return null;
      }
      return null;
    }
  });
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'disconnected');
});

test('verifyMailbox returns unknown when the server disconnects before the banner', async () => {
  const factory = scriptedSocketFactory({ banner: 'CLOSE' });
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'disconnected');
});

test('verifyMailbox returns unknown on connection error', async () => {
  const factory = scriptedSocketFactory({
    onCommand(line, socket) {
      if (line.startsWith('EHLO')) {
        const error = new Error('connect ECONNREFUSED');
        error.code = 'ECONNREFUSED';
        socket.emit('error', error);
        return null;
      }
      return null;
    }
  });
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'connection_error:ECONNREFUSED');
});

test('verifyMailbox returns unknown on rate-limited banner (421)', async () => {
  const factory = scriptedSocketFactory({ banner: '421 4.7.0 Too many connections, try later' });
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'unknown');
  assert.equal(result.code, 421);
  assert.equal(result.reason, 'banner_rejected:421');
});

test('verifyMailbox returns unknown on 4xx MAIL FROM (rate limit)', async () => {
  const factory = scriptedSocketFactory({ mailFrom: '451 4.3.0 Rate limit exceeded' });
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'unknown');
  assert.equal(result.code, 451);
  assert.equal(result.reason, 'mail_from_rejected:451');
});

test('verifyMailbox falls back to HELO when EHLO is rejected', async () => {
  const factory = scriptedSocketFactory({
    onCommand(line) {
      if (line.startsWith('EHLO')) return '500 5.5.2 Command unrecognized';
      if (line.startsWith('HELO')) return '250 mx.example.com greets you';
      if (line.startsWith('MAIL FROM')) return '250 2.1.0 Sender OK';
      if (line.startsWith('RCPT TO')) return '250 2.1.5 Recipient OK';
      return null;
    }
  });
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'valid');
  assert.equal(result.code, 250);
  const written = factory.sockets[0].written;
  assert.ok(written.some((line) => line.startsWith('HELO test.local')));
});

test('verifyMailbox returns unknown when both EHLO and HELO are rejected', async () => {
  const factory = scriptedSocketFactory({
    onCommand(line) {
      if (line.startsWith('EHLO')) return '500 5.5.2 Command unrecognized';
      if (line.startsWith('HELO')) return '502 5.5.1 Not implemented';
      return null;
    }
  });
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'unknown');
  assert.equal(result.code, 502);
  assert.equal(result.reason, 'helo_rejected:502');
});

test('verifyMailbox handles multiline EHLO reply', async () => {
  const factory = scriptedSocketFactory({
    ehlo: '250-mx.example.com\r\n250-8BITMIME\r\n250 SIZE 35882577'
  });
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'valid');
});

test('verifyMailbox handles chunked multiline data delivery', async () => {
  const factory = (() => {
    const base = scriptedSocketFactory();
    return (opts) => {
      const socket = base(opts);
      const original = socket.onCommand;
      socket.onCommand = (line, sock) => {
        const reply = original(line, sock);
        if (typeof reply === 'string') {
          // Deliver the reply in two TCP chunks with split CRLF boundaries.
          setImmediate(() => sock.emit('data', Buffer.from(reply.slice(0, 4))));
          setImmediate(() => sock.emit('data', Buffer.from(`${reply.slice(4)}\r\n`)));
          return null;
        }
        return reply;
      };
      return socket;
    };
  })();
  const result = await verifyMailbox({ ...BASE_OPTS, socketFactory: factory });
  assert.equal(result.status, 'valid');
});

test('verifyMailbox returns unknown on missing arguments', async () => {
  const result = await verifyMailbox({ email: '', mxHost: '' });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'missing_argument');
});

// --- probeCatchAll ------------------------------------------------------------

test('probeCatchAll reports catch-all when random address is accepted', async () => {
  const factory = scriptedSocketFactory({ rcptTo: '250 2.1.5 Recipient OK' });
  const result = await probeCatchAll({
    domain: 'example.com',
    mxHost: 'mx.example.com',
    timeoutMs: 200,
    heloDomain: 'test.local',
    mailFrom: 'probe@test.local',
    socketFactory: factory
  });
  assert.equal(result.catchAll, true);
  assert.equal(result.code, 250);

  const rcptLine = factory.sockets[0].written.find((line) => line.startsWith('RCPT TO'));
  assert.match(rcptLine, /^RCPT TO:<[a-z0-9-]+@example\.com>\r\n$/);
  assert.ok(!rcptLine.includes('@example.com@'));
});

test('probeCatchAll reports not catch-all when random address is rejected', async () => {
  const factory = scriptedSocketFactory({ rcptTo: '550 5.1.1 User unknown' });
  const result = await probeCatchAll({
    domain: 'example.com',
    mxHost: 'mx.example.com',
    timeoutMs: 200,
    heloDomain: 'test.local',
    mailFrom: 'probe@test.local',
    socketFactory: factory
  });
  assert.equal(result.catchAll, false);
  assert.equal(result.code, 550);
  assert.equal(result.reason, 'rcpt_rejected');
});

test('probeCatchAll returns null verdict on tempfail or infrastructure issues', async () => {
  const tempfail = scriptedSocketFactory({ rcptTo: '452 4.3.1 Insufficient storage' });
  const tempfailResult = await probeCatchAll({
    domain: 'example.com',
    mxHost: 'mx.example.com',
    timeoutMs: 200,
    heloDomain: 'test.local',
    mailFrom: 'probe@test.local',
    socketFactory: tempfail
  });
  assert.equal(tempfailResult.catchAll, null);
  assert.equal(tempfailResult.code, 452);
  assert.equal(tempfailResult.reason, 'rcpt_tempfail');

  const hanging = scriptedSocketFactory({ banner: 'HANG' });
  const hangingResult = await probeCatchAll({
    domain: 'example.com',
    mxHost: 'mx.example.com',
    timeoutMs: 60,
    heloDomain: 'test.local',
    mailFrom: 'probe@test.local',
    socketFactory: hanging
  });
  assert.equal(hangingResult.catchAll, null);
  assert.equal(hangingResult.reason, 'timeout');
});

test('probeCatchAll uses a unique random local part per probe', async () => {
  const seen = new Set();
  for (let i = 0; i < 5; i += 1) {
    const factory = scriptedSocketFactory();
    await probeCatchAll({
      domain: 'example.com',
      mxHost: 'mx.example.com',
      timeoutMs: 200,
      heloDomain: 'test.local',
      mailFrom: 'probe@test.local',
      socketFactory: factory
    });
    const rcptLine = factory.sockets[0].written.find((line) => line.startsWith('RCPT TO'));
    const local = /^RCPT TO:<([^@]+)@/.exec(rcptLine)[1];
    assert.ok(!seen.has(local), 'local parts must be unique across probes');
    seen.add(local);
  }
});

// --- makeRandomLocalPart ------------------------------------------------------

test('makeRandomLocalPart returns unique syntax-safe local parts', () => {
  const first = makeRandomLocalPart();
  const second = makeRandomLocalPart();
  assert.notEqual(first, second);
  assert.match(first, /^[a-z0-9-]+$/);
  assert.ok(first.length > 0 && first.length <= 64);
});
