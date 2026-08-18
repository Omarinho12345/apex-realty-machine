// lib/notify.js — alert channel. Default: hermes (console + log file). Optional Telegram/Discord.
const config = require('./config');

function toTelegram(text) {
  const { token, chatId } = config.telegram;
  if (!token || !chatId) return;
  return fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
  }).catch(() => {});
}

function toDiscord(text) {
  if (!config.discordWebhook) return;
  return fetch(config.discordWebhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: text.slice(0, 1900) }),
  }).catch(() => {});
}

async function alert(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  const fs = require('fs');
  const path = require('path');
  const logDir = path.join(config.root, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.appendFileSync(path.join(logDir, 'alerts.log'), line + '\n');

  if (config.alertChannel === 'telegram') await toTelegram(msg);
  else if (config.alertChannel === 'discord') await toDiscord(msg);
  // hermes = console + log file above; the Hermes session surfaces new log lines.
}

module.exports = { alert };
