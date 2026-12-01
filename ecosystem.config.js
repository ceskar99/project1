'use strict';

const fs = require('fs');
const path = require('path');

const root = __dirname;
const runtimeHome = 'C:\\home\\ubuntu';

function loadEnv(file) {
  const env = {};
  if (!fs.existsSync(file)) return env;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    const eq = text.indexOf('=');
    if (eq < 1) continue;
    const key = text.slice(0, eq).trim();
    let value = text.slice(eq + 1).trim();
    if (value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
         (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

const dashboardEnv = loadEnv(path.join(root, 'dashboard', '.env'));
const whatsappEnv = loadEnv(path.join(root, 'whatsapp-bot', '.env'));
const aiEnv = loadEnv(path.join(root, 'CLIENTS-AI-BOTS', '.env'));

function appEnv(extra, envFile, overrides) {
  return Object.assign(
    {},
    envFile || {},
    { HOME: runtimeHome },
    extra || {},
    overrides || {}
  );
}

function app(name, script, args, cwd, env) {
  const config = {
    name,
    script: path.join(root, script),
    cwd: path.join(root, cwd),
    env: appEnv(env, null, { PWD: path.join(root, cwd) }),
    interpreter: 'node',
    exec_mode: 'fork',
    autorestart: true,
    watch: false,
    merge_logs: true
  };
  if (args !== undefined) config.args = args;
  return config;
}

const apps = [];

// AWS online: dashboard
apps.push(Object.assign(
  app('dashboard', 'dashboard\\server.js', undefined, 'dashboard'),
  { env: Object.assign({}, dashboardEnv, {
    HOME: runtimeHome,
    PWD: path.join(root, 'dashboard'),
    PORT: '3100'
  }) }
));

// AWS online: server
apps.push(Object.assign(
  app('server', 'whatsapp-bot\\server.js', undefined, 'whatsapp-bot'),
  { env: Object.assign({}, whatsappEnv, {
    HOME: runtimeHome,
    PWD: path.join(root, 'whatsapp-bot'),
    PORT: '3000'
  }) }
));

// AWS online: ai-dashboard
apps.push(Object.assign(
  app('ai-dashboard', 'CLIENTS-AI-BOTS\\src\\dashboard\\server.js', undefined, 'CLIENTS-AI-BOTS'),
  { env: Object.assign({}, aiEnv, {
    HOME: runtimeHome,
    PWD: path.join(root, 'CLIENTS-AI-BOTS'),
    PORT: '3101'
  }) }
));

// AWS online: ai-dan
apps.push(Object.assign(
  app('ai-dan', 'CLIENTS-AI-BOTS\\src\\worker.js', ['dan'], 'CLIENTS-AI-BOTS'),
  { env: Object.assign({}, aiEnv, {
    HOME: runtimeHome,
    PWD: path.join(root, 'CLIENTS-AI-BOTS'),
    PORT: '3100',
    AI_DEVICE_LABEL: 'CESKODE AI Assistant'
  }) }
));

// AWS online bots: bot-Admin, bot-Drizzythedj, bot-verifier, bot-Valentine
apps.push(app('bot-Admin', 'CLIENTS-BOTS\\bot.js', ['Admin'], 'CLIENTS-BOTS'));
apps.push(app('bot-Drizzythedj', 'CLIENTS-BOTS\\bot.js', ['Drizzythedj'], 'CLIENTS-BOTS'));
apps.push(app('bot-verifier', 'CLIENTS-BOTS\\bot.js', ['verifier'], 'CLIENTS-BOTS'));
apps.push(app('bot-Valentine', 'CLIENTS-BOTS\\bot.js', ['Valentine'], 'CLIENTS-BOTS'));

// New status bot: fresh runtime auth dir, QR written to status-bot-qr.png
apps.push(app('status-bot-new', 'whatsapp-status-bot-new\\index.js', undefined, 'whatsapp-status-bot-new'));

module.exports = { apps };
