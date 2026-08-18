// lib/config.js — loads .env, exposes inboxes + caps + alert config
const fs = require('fs');
const path = require('path');

function loadEnv(file = path.join(__dirname, '..', '.env')) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2];
    }
  } catch { /* no .env — defaults only */ }
  return out;
}

const env = loadEnv();

const inboxes = [];
for (let i = 1; i <= 8; i++) {
  const addr = env[`INBOX_${i}`];
  const pass = env[`PASS_${i}`];
  if (addr && pass) inboxes.push({ addr, pass });
}

module.exports = {
  env,
  inboxes,
  smtp: { host: env.SMTP_HOST || 'smtp.titan.email', port: Number(env.SMTP_PORT || 587) },
  imap: { host: env.IMAP_HOST || 'imap.titan.email', port: Number(env.IMAP_PORT || 993) },
  capPerInbox: Number(env.CAP_PER_INBOX || 25),
  rampStartCap: Number(env.RAMP_START_CAP || 6),
  throttleBouncePct: Number(env.THROTTLE_BOUNCE_PCT || 3),
  alertChannel: env.ALERT_CHANNEL || 'hermes',
  telegram: { token: env.TELEGRAM_BOT_TOKEN || '', chatId: env.TELEGRAM_CHAT_ID || '' },
  discordWebhook: env.DISCORD_WEBHOOK_URL || '',
  senderFirstName: env.SENDER_FIRST_NAME || 'Johan',
  teasersDir: env.TEASERS_DIR || path.join(__dirname, '..', 'teasers'),
  root: path.join(__dirname, '..'),
};
