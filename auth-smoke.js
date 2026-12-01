'use strict';

// Authenticated end-to-end smoke test for the CESKODE native client APIs.
// Run on the dashboard host so it can read the SQLite database directly.
// It creates one temporary client account and exercises signup, login,
// Google ticket exchange, AI balance/top-up/trial, payments and APK download.

const http = require('http');
const crypto = require('crypto');
const Database = require('/home/ubuntu/dashboard/node_modules/better-sqlite3');

const db = new Database('/home/ubuntu/dashboard/dashboard.db');
db.pragma('busy_timeout = 10000');

const DEVICE = 'Smoke Pixel 9';
const HOST = '127.0.0.1';
const PORT = 3100;
const IP = '203.0.113.9';
const jars = {};
const failures = [];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function cookieHeader(jar) {
  if (!jar || !jars[jar]) return '';
  return Object.entries(jars[jar]).map(([k, v]) => `${k}=${v}`).join('; ');
}

function saveCookies(jar, setCookie) {
  if (!jar || !setCookie) return;
  if (!jars[jar]) jars[jar] = {};
  for (const line of (Array.isArray(setCookie) ? setCookie : [setCookie])) {
    const pair = String(line).split(';')[0];
    const at = pair.indexOf('=');
    if (at > 0) jars[jar][pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
}

function call(method, route, options = {}) {
  const { jar, body, headers = {}, discard = false } = options;
  const payload = body === undefined ? null : JSON.stringify(body);
  const requestHeaders = {
    Accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
    'X-Ceskode-Client': 'native-android/1.0.1',
    'X-Ceskode-Device': DEVICE,
    'X-Real-IP': IP,
    ...headers
  };
  if (payload !== null) {
    requestHeaders['Content-Type'] = 'application/json';
    requestHeaders['Content-Length'] = Buffer.byteLength(payload);
  }
  const cookie = cookieHeader(jar);
  if (cookie) requestHeaders.Cookie = cookie;

  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: PORT, method, path: route, headers: requestHeaders }, res => {
      saveCookies(jar, res.headers['set-cookie']);
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (!discard) chunks.push(chunk);
      });
      res.on('end', () => {
        const raw = discard ? Buffer.alloc(0) : Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let json = null;
        if ((res.headers['content-type'] || '').includes('json') && text) {
          try { json = JSON.parse(text); } catch (e) { json = null; }
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json, size });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function check(label, condition, detail = '') {
  const ok = !!condition;
  if (!ok) failures.push(label + (detail ? ` — ${detail}` : ''));
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
}

function uniqueFixtures() {
  for (let i = 0; i < 20; i++) {
    const username = 'smoke' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
    const localphone = '7' + String(crypto.randomInt(10000000, 99999999));
    const phone = '254' + localphone;
    const taken = db.prepare(
      'SELECT 1 FROM clients_auth WHERE client_name = ? OR phone = ?'
    ).get(username, phone);
    if (!taken) return { username, localphone, phone, password: 'SmokeTest123!' };
  }
  throw new Error('Could not generate unique smoke fixtures');
}

async function main() {
  const fixture = uniqueFixtures();
  const api = '/client/api';
  const jar = 'signup';

  const usernameResult = await call('POST', `${api}/register/username`, {
    jar, body: { username: fixture.username }
  });
  check('username availability', usernameResult.status === 200 && usernameResult.json && usernameResult.json.ok,
    `status=${usernameResult.status}`);

  const start = await call('POST', `${api}/register/start`, {
    jar, body: {
      username: fixture.username,
      cc: '254',
      localphone: fixture.localphone,
      agree: true
    }
  });
  check('signup start', start.status === 200 && start.json && start.json.ok,
    `status=${start.status} ${start.json && start.json.error || ''}`);

  const pending = db.prepare(
    'SELECT code FROM pending_codes WHERE phone = ? ORDER BY expires_at DESC LIMIT 1'
  ).get(fixture.phone);
  check('verification code stored', !!pending && !!pending.code);
  if (!pending) throw new Error('No verification code was stored');

  const verify = await call('POST', `${api}/register/verify`, {
    jar, body: { phone: fixture.phone, code: String(pending.code), username: fixture.username }
  });
  check('signup verify', verify.status === 200 && verify.json && verify.json.authToken,
    `status=${verify.status} ${verify.json && verify.json.error || ''}`);
  if (!verify.json || !verify.json.authToken) throw new Error('Signup verification failed');

  const finish = await call('POST', `${api}/register/finish`, {
    jar, body: {
      phone: fixture.phone,
      username: fixture.username,
      password: fixture.password,
      password2: fixture.password,
      authToken: verify.json.authToken,
      startTrial: false
    }
  });
  check('signup finish', finish.status === 200 && finish.json && finish.json.ok,
    `status=${finish.status} ${finish.json && finish.json.error || ''}`);
  if (!finish.json || !finish.json.ok) throw new Error('Signup finish failed');

  const clientRow = db.prepare('SELECT id, client_name FROM clients_auth WHERE client_name = ?').get(fixture.username);
  check('account row created', !!clientRow && Number(clientRow.id) > 0);

  const me = await call('GET', `${api}/me`, { jar });
  check('authenticated /me', me.status === 200 && me.json && me.json.account && me.json.account.clientName === fixture.username,
    `status=${me.status}`);

  const notices = await call('GET', `${api}/notifications`, { jar });
  const noticeText = notices.json ? JSON.stringify(notices.json.notifications || []) : notices.text;
  check('notifications endpoint returns real items',
    notices.status === 200 && Array.isArray(notices.json && notices.json.notifications) && notices.json.notifications.length > 0,
    `status=${notices.status}, items=${notices.json && notices.json.notifications ? notices.json.notifications.length : 0}`);
  check('notifications do not say Try again', !/try again/i.test(noticeText));

  const balance = await call('GET', `${api}/ai/balance`, { jar });
  check('AI balance', balance.status === 200 && balance.json && Number.isFinite(Number(balance.json.balance)),
    `status=${balance.status}, balance=${balance.json && balance.json.balance}`);

  const topupInfo = await call('GET', `${api}/ai/topup`, { jar });
  check('AI top-up options',
    topupInfo.status === 200 && topupInfo.json && Array.isArray(topupInfo.json.quickAmounts) && topupInfo.json.quickAmounts.includes(100),
    `status=${topupInfo.status}`);

  const topup = await call('POST', `${api}/ai/topup`, {
    jar,
    body: {
      amount: 100,
      mpesa_message: 'SMOKE TEST Confirmation. Amount KSh 100.00 paid to 0748737422. Transaction ID SMOKE12345.'
    }
  });
  check('AI top-up claim', topup.status === 200 && topup.json && Number(topup.json.claimId) > 0,
    `status=${topup.status}, claim=${topup.json && topup.json.claimId}`);

  const trial = await call('POST', `${api}/ai/trial`, { jar });
  check('AI trial', trial.status === 200 && trial.json && trial.json.ok,
    `status=${trial.status} ${trial.json && trial.json.error || ''}`);

  const assistantConfig = await call('GET', `${api}/assistant/config`, { jar });
  check('AI assistant config', assistantConfig.status === 200 && assistantConfig.json &&
    assistantConfig.json.config && typeof assistantConfig.json.config === 'object',
    `status=${assistantConfig.status} ${assistantConfig.json && assistantConfig.json.error || ''}`);

  const aiLinkBefore = await call('GET', `${api}/assistant/link/status`, { jar });
  check('AI assistant link status', aiLinkBefore.status === 200 && aiLinkBefore.json &&
    typeof aiLinkBefore.json.state === 'string',
    `status=${aiLinkBefore.status}, state=${aiLinkBefore.json && aiLinkBefore.json.state}`);

  const aiSetup = await call('POST', `${api}/assistant/setup`, {
    jar,
    body: {
      type: 'Individual',
      useCases: [{
        category: 'Personal message handling',
        subcategory: 'Everyday conversations',
        useCase: 'Automatic replies to incoming messages'
      }],
      keyMode: 'ceskode',
      assistantName: 'Smoke Assistant',
      businessName: 'Smoke Test',
      industry: 'Retail',
      personality: 'Helpful',
      tone: 'friendly',
      language: 'English'
    }
  });
  check('AI assistant setup save', aiSetup.status === 200 && aiSetup.json && aiSetup.json.ok,
    `status=${aiSetup.status} ${aiSetup.json && aiSetup.json.error || ''}`);

  const assistantSaved = await call('GET', `${api}/assistant/config`, { jar });
  check('AI assistant order saved', assistantSaved.status === 200 && assistantSaved.json && assistantSaved.json.order,
    `status=${assistantSaved.status}`);

  const plans = await call('GET', `${api}/pay/plans`, { jar });
  check('pay plans', plans.status === 200 && plans.json && plans.json.plans && plans.json.plans.length === 3 &&
    plans.json.plans.every(plan => Number(plan.price) > 0),
    `status=${plans.status}`);

  const loginJar = 'login';
  const login = await call('POST', `${api}/login`, {
    jar: loginJar,
    body: { identifier: fixture.phone, password: fixture.password, cc: '254' }
  });
  check('password login notification path', login.status === 200 && login.json && login.json.ok,
    `status=${login.status} ${login.json && login.json.error || ''}`);

  const ticket = crypto.randomBytes(16).toString('hex');
  if (clientRow) {
    db.prepare('INSERT INTO native_login_tickets (token, client_id, at) VALUES (?, ?, ?)')
      .run(ticket, clientRow.id, Date.now());
  }
  const googleJar = 'google';
  const exchange = await call('POST', `${api}/auth/native/exchange`, {
    jar: googleJar, body: { ticket }
  });
  check('Google ticket exchange', exchange.status === 200 && exchange.json && exchange.json.ok,
    `status=${exchange.status} ${exchange.json && exchange.json.error || ''}`);
  const ticketLeft = db.prepare('SELECT 1 FROM native_login_tickets WHERE token = ?').get(ticket);
  check('Google ticket consumed once', !ticketLeft);

  const downloadPage = await call('GET', '/app/download', { jar: loginJar });
  check('authenticated download page',
    downloadPage.status === 200 && /Download APK/.test(downloadPage.text),
    `status=${downloadPage.status}`);
  check('download page hides build details',
    !/APK_BUILD|build details|signing|sha-?256|[a-f0-9]{40}/i.test(downloadPage.text));

  const apk = await call('GET', '/app/download/ceskode.apk', { jar: loginJar, discard: true });
  check('authenticated APK download',
    apk.status === 200 && /CESKODE\.apk/i.test(String(apk.headers['content-disposition'] || '')),
    `status=${apk.status}, bytes=${apk.size}`);

  await sleep(5000);

  const portalRows = db.prepare(`SELECT id, event, account, method, device, whatsapp_status, whatsapp_error
    FROM portal_notifications WHERE account = ? ORDER BY id DESC`).all(fixture.username);
  const events = portalRows.map(row => row.event);
  check('download reported', events.includes('download'));
  check('registration reported', events.includes('register'));
  check('logins reported', events.filter(event => event === 'login').length >= 2,
    `count=${events.filter(event => event === 'login').length}`);
  check('phone model recorded on every report',
    portalRows.length > 0 && portalRows.every(row => String(row.device || '').includes(DEVICE)),
    `devices=${[...new Set(portalRows.map(row => row.device))].join(', ')}`);
  check('WhatsApp status resolved after delivery attempt',
    portalRows.length > 0 && portalRows.every(row => row.whatsapp_status !== 'pending'),
    `statuses=${[...new Set(portalRows.map(row => row.whatsapp_status))].join(', ')}`);

  const claims = db.prepare(`SELECT id, plan, amount, status FROM payment_claims
    WHERE client_name = ? AND plan = 'ai-assistant' ORDER BY id DESC`).all(fixture.username);
  check('AI top-up stored as ai-assistant claim',
    claims.length > 0 && Number(claims[0].amount) === 100,
    `count=${claims.length}`);

  const auditActions = db.prepare(`SELECT action, COUNT(*) AS count FROM audit_log
    WHERE target = ? GROUP BY action`).all(fixture.username).reduce((acc, row) => {
    acc[row.action] = row.count;
    return acc;
  }, {});
  for (const action of ['client.register', 'client.login', 'ai.payment.claim', 'client.trial_use', 'client.apk_download']) {
    check(`audit ${action}`, Number(auditActions[action]) > 0, `count=${auditActions[action] || 0}`);
  }

  console.log('\nSUMMARY ' + JSON.stringify({
    account: fixture.username,
    phone: fixture.phone.replace(/^254/, '0'),
    portalEvents: events,
    portalStatuses: [...new Set(portalRows.map(row => row.whatsapp_status))],
    aiClaimIds: claims.map(row => row.id),
    auditActions,
    failures
  }));

  if (failures.length) process.exitCode = 1;
}

main().catch(error => {
  console.error('SMOKE ERROR', error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
