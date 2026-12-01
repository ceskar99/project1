'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const Database = require('/home/ubuntu/dashboard/node_modules/better-sqlite3');

const DB_PATH = '/home/ubuntu/dashboard/dashboard.db';
const APK = '/home/ubuntu/dashboard/downloads/ceskode-client.apk';
const EXPECTED_SHA = '5b71a94adde7d743962aa61b488627bca434cbd4975e3016101f031df619e85c';
const HOST = '127.0.0.1';
const PORT = 3100;
const DEVICE = 'Final Verify Pixel 9';

const db = new Database(DB_PATH);
db.pragma('busy_timeout = 10000');
const failures = [];
const jar = {};

function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(label);
}

function cookieHeader() {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function saveCookies(setCookie) {
  if (!setCookie) return;
  for (const line of setCookie) {
    const pair = String(line).split(';')[0];
    const idx = pair.indexOf('=');
    if (idx > 0) jar[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
}

function call(method, route, options = {}) {
  const { body, headers = {}, discard = false } = options;
  const payload = body === undefined ? null : JSON.stringify(body);
  const requestHeaders = {
    Accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
    'X-Ceskode-Client': 'native-android/1.0.1',
    'X-Ceskode-Version-Code': '4',
    'X-Ceskode-Device': DEVICE,
    ...headers
  };
  if (payload !== null) {
    requestHeaders['Content-Type'] = 'application/json';
    requestHeaders['Content-Length'] = Buffer.byteLength(payload);
  }
  const cookie = cookieHeader();
  if (cookie) requestHeaders.Cookie = cookie;

  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: PORT, method, path: route, headers: requestHeaders }, res => {
      saveCookies(res.headers['set-cookie']);
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (!discard) chunks.push(chunk);
      });
      res.on('end', () => {
        const buf = discard ? Buffer.alloc(0) : Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        if ((res.headers['content-type'] || '').includes('json') && text) {
          try { json = JSON.parse(text); } catch (e) { }
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json, size, buf });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function main() {
  const name = 'finalverify' + Date.now().toString(36);
  const phone = '2547' + crypto.randomInt(10000000, 99999999);
  const ticket = crypto.randomBytes(16).toString('hex');

  const result = db.prepare(
    `INSERT INTO clients_auth (client_name, phone, password_hash, verified, suspended, created_at, display_name, email_verified)
     VALUES (?, ?, ?, 1, 0, datetime('now'), ?, 0)`
  ).run(name, phone, 'final-verify-not-a-real-password', 'Final Verify');
  const id = Number(result.lastInsertRowid);
  db.prepare('INSERT INTO native_login_tickets (token, client_id, at) VALUES (?, ?, ?)')
    .run(ticket, id, Date.now());

  try {
    const exchange = await call('POST', '/client/api/auth/native/exchange', { body: { ticket } });
    check('temporary authenticated session', exchange.status === 200 && exchange.json && exchange.json.ok,
      `status=${exchange.status}`);

    const update = await call('GET', '/client/api/app/update');
    check('app vault reports build 5 with changelog',
      update.status === 200 && update.json && update.json.available === true &&
      Number(update.json.versionCode) === 5 && update.json.versionName === '1.0.1' &&
      Array.isArray(update.json.changelog) && update.json.changelog.length > 0 &&
      !/sha-?256|\b[a-f0-9]{40,}\b/i.test(JSON.stringify(update.json)),
      `status=${update.status}, code=${update.json && update.json.versionCode}`);

    const apiApk = await call('GET', '/client/api/app/download');
    const apiHash = crypto.createHash('sha256').update(apiApk.buf).digest('hex');
    check('authenticated vault APK bytes match staged release',
      apiApk.status === 200 && apiApk.size === fs.statSync(APK).size && apiHash === EXPECTED_SHA,
      `status=${apiApk.status}, bytes=${apiApk.size}, sha=${apiHash.slice(0, 12)}…`);

    const page = await call('GET', '/app/download');
    check('authenticated /app/download page hides build details',
      page.status === 200 && /Download APK/i.test(page.text) &&
      !/APK_BUILD|build details|signing|sha-?256|\b[a-f0-9]{40,}\b/i.test(page.text),
      `status=${page.status}`);

    const webApk = await call('GET', '/app/download/ceskode.apk');
    const webHash = crypto.createHash('sha256').update(webApk.buf).digest('hex');
    check('public download APK bytes match staged release',
      webApk.status === 200 && webApk.size === fs.statSync(APK).size && webHash === EXPECTED_SHA,
      `status=${webApk.status}, bytes=${webApk.size}, sha=${webHash.slice(0, 12)}…`);

    const release = JSON.parse(fs.readFileSync('/home/ubuntu/dashboard/app-vault/release.json', 'utf8'));
    check('release manifest has no internal build details',
      !/sha-?256|sha1|signature|keystore|certificate|internal|fingerprint|\b[a-f0-9]{40,}\b/i.test(JSON.stringify(release)) &&
      release.versionCode === 5 && release.versionName === '1.0.1',
      JSON.stringify(Object.keys(release)));
  } finally {
    db.transaction(() => {
      db.prepare('DELETE FROM native_login_tickets WHERE client_id = ?').run(id);
      db.prepare('DELETE FROM sessions WHERE client_id = ?').run(id);
      db.prepare('DELETE FROM portal_notifications WHERE account = ?').run(name);
      db.prepare('DELETE FROM audit_log WHERE actor = ? OR target = ?').run(name, name);
      db.prepare('DELETE FROM notification_reads WHERE client_name = ?').run(name);
      db.prepare('DELETE FROM client_subscriptions WHERE client_name = ?').run(name);
      db.prepare('DELETE FROM payment_claims WHERE client_name = ?').run(name);
      db.prepare('DELETE FROM clients_auth WHERE id = ?').run(id);
    })();
    console.log('TEMP_ACCOUNT_REMOVED ' + name);
  }

  const remaining = db.prepare('SELECT id, client_name FROM clients_auth ORDER BY id').all();
  check('no temporary or smoke accounts remain',
    remaining.length === 9 && !remaining.some(r => /smoke|finalverify/i.test(r.client_name)),
    remaining.map(r => r.client_name).join(', '));
  db.close();

  if (failures.length) {
    console.error('FINAL_VERIFY_FAILED ' + failures.length);
    process.exit(1);
  }
  console.log('FINAL_VERIFY_OK');
}

main().catch(e => {
  console.error('FINAL_VERIFY_ERROR ' + e.message);
  process.exit(1);
});
